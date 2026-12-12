# dsh-android

一台真实的 Android 设备，放在 DeepSeek Harness 的对话旁边 —— 模拟器或 USB 手机都行，全部通过 `adb` 驱动。

- **实时画面**：设备硬件 H.264 编码器直出码流，浏览器 `WebCodecs` 解码上屏。不转码、不重封装、不截图轮询。
- **20 个 `android_*` 工具**：查设备、点按、输入、读界面树、读日志、看内存、构建安装并启动。
- **一个可操作的侧边栏面板**：你手动点、代理用工具点，走的是同一条代码路径。
- **合并的功能按钮**：设备操作与显示选项（适配、边框、背景、信息）在同一个下拉里。

## 为什么是 H.264 + WebCodecs（方案A）

上一版把 `screencap -p` 放在设备端循环里产出 PNG，再以 `multipart/x-mixed-replace` 推给浏览器。每一帧都要设备侧编码一次 PNG、浏览器侧解码一次 PNG，代价压在两端最贵的 CPU 上。在同一台 1256×2760、120Hz 的手机上实测：

| | 每帧 | 帧率 | 带宽 |
|---|---|---|---|
| `screencap -p` PNG 轮询 | ~250 ms | **~4 fps** | 157 KB/帧 ≈ **600 KB/s** |
| `screenrecord` H.264 + WebCodecs | — | **~116 fps** | ≈ **660 KB/s** |

帧率提升约 **29 倍**，带宽几乎不变。差别不是"调了参数"，而是把编码这件事交给了设备本来就有、闲置着的硬件编码器：

```
adb exec-out screenrecord --output-format=h264 -   →  stdout 上的 Annex-B 原始码流
         │
         ├─ AnnexBSplitter   把一个画面切成一个 access unit
         ├─ SPS 解析         得出 codec 字符串与编码尺寸
         └─ WebSocket        原样下发
                                   ↓
                            VideoDecoder（optimizeForLatency）
                                   ↓
                                  canvas
```

链路上没有任何一处转码，线上传的字节就是编码器的输出，浏览器按媒体元素的方式消费它。这就是延迟真正下降的原因。

几个实现细节决定了它"看起来即时"而不只是"帧率高"：

- `screenrecord --output-format=h264 -` 是**流**而不是文件：第一帧只花一次 adb 握手，不用等一段录像写完。
- `screenrecord` 不接受 `WIDTHx0`，所以先读一次真实分辨率，再按比例算高度，并保持偶数（部分硬件编码器拒绝奇数尺寸）。
- 解码器设 `optimizeForLatency: true`，且**不**给 `description` —— 没有它就是 Annex-B，设备内联的 SPS/PPS 直接可用，不必编造 avcC。
- **新帧覆盖旧帧**：解码完的多帧只画最后一帧。补画积压会显示"已经发生过的动作"，在高帧率下反而更明显地表现为延迟。
- `decodeQueueSize > 24` 时丢帧而不是堆积：积压是延迟可见的一半。

## 为什么不用 sendevent，以及最终怎么做到的

`sendevent` 直写 evdev 只需亚毫秒，但在这台设备上**无根做不到**：

| 途径 | 结果 |
|---|---|
| `sendevent /dev/input/eventX` | `Permission denied` —— SELinux 禁止 shell 写 `input_device` |
| `/dev/uinput`（可创建虚拟触摸设备） | 打不开（DAC 组是 `net_bt_admin`，shell 虽在组内，SELinux 仍拒绝） |
| `su` / `adb root` | 量产版本不可用，`SELinux: Enforcing` |

绕过 SELinux 需要 root，没有。但**贵的那一步不是 binder 调用，而是每次调用外面的 JVM**：`input motionevent` 每条命令都要在设备上启动一个 `app_process`（≈33 ms）。

所以答案不是绕过权限，而是**只启动一次**：让一个常驻的 `app_process` 持有那条 binder 连接，宿主把事件写进它的 stdin。

| 方式 | 每次触摸 | 吞吐 |
|---|---|---|
| `input motionevent` | 33 ms | ~30/s |
| **常驻注入进程** | **0.64 ms** | **~1550/s** |

实现要点：

- `resources/injector/Injector.java` 通过反射拿到 `android.hardware.input.IInputManager`（和 `input` 命令走同一条路，所以 shell 有权调用；`app_process` 也不受隐藏 API 限制）
- 编译成 `resources/injector/injector.dex`（约 4 KB），随包分发，安装时无需任何工具链
- `node tools/build-injector.mjs` 可从源码重建；`--check` 校验仓库里的 dex 是否过期
- 启动时若设备上已有同尺寸的 dex 就不重复推送；`Q` 退出，`ERR <msg>` 回报异常
- **失败自动回退**：注入器起不来（老系统、策略更严的设备等）就退回 `input motionevent`，只是回到 30Hz
- 后端在串流接入时通过 `{type:"touch"}` 告知面板：走注入器时拖动节流从 33 ms 提到 **8 ms**（约 125Hz），HUD 的"触摸"一行也会显示当前是"注入"还是"回退"

**同时修掉一个泄漏**：只杀本地 `adb` 客户端并不会结束设备端的 `screenrecord`，一次测试跑下来留了 **11 个**编码器进程。现在每次启动把 pid 写到设备上（`/data/local/tmp/dsh-screenrecord-<serial>.pid`），停止时校验 `/proc/<pid>/cmdline` 含 `screenrecord` 后再精确 kill，避免误杀复用的 pid。

### 拖动为什么能跟着鼠标

`input swipe` 是**一条命令执行完整个手势**，所以松手之前设备根本不知道有这回事——画面只能在释放后滚动。要跟着鼠标，必须把触摸拆成增量事件（down / move… / up）逐条注入，见上一节。于是：

- 按下后**立即**发 `DOWN`（或按住/移动超过阈值时接管），画面立刻进入按下态
- 移动按 **~30 Hz 节流**推送（设备能消化的上限），只保留最新位置——历史位置没有意义，重放只会制造延迟
- 松开发 `UP`

代价与取舍写在代码里：`sendevent` 直写 evdev 只需亚毫秒，但 shell 无权写 `/dev/input`；真正的 120Hz 注入需要像 scrcpy 那样在设备上常驻一个 dex 服务，那是另一个量级的工程量。30Hz 是"零额外依赖"与"丝滑"之间的平衡点。

实测：一次 0.76 秒的拖动过程中，面板收到 **68 帧**（间隔 13–20 ms），也就是拖动期间画面以约 50–75 fps 跟随。改动前是 0 帧。

**点击没有被降级**：手势在按下后要"移动超过阈值"或"按住 40 ms"才接管触摸，所以一次快速点击仍然只是**一条** `input tap`。

两处兜底防止设备卡在"按住"状态：

- 手势开始后 2.5 秒内没有任何事件 → 自动补发 `UP`
- 面板卸载/断开时 → 在最后位置补发 `UP`

## 延迟：先量，再改

面板的"操作延迟"来自两段，分开量才能知道该改哪一段。

**输入段（大头）。** 原先每次点击，宿主侧要走 `resolveTarget()` → `adb devices -l` + `getprop`，再 `spawn` 一次 `adb shell input tap`。在 PKB110 上实测：

| 步骤 | 耗时 |
|---|---|
| `resolveTarget()` | 111 ms |
| `screenSize()`（首次未缓存） | 63 ms |
| `adb shell input tap`（每次 spawn） | 85 ms |
| **合计** | **~259 ms** |

也就是说，手指抬起后将近三分之一秒，触摸才刚发出。现在：

- 点击直接信任它正在串流的那台设备，不再每次列举设备
- 输入写进**常驻的 `adb shell`**，不再每次拉起 adb 与设备 shell
- 面板接入串流时预热 shell 与屏幕尺寸，首个点击也不付这笔钱

| 步骤 | 耗时 |
|---|---|
| 解析设备 | 0（复用串流绑定） |
| 通道写入 | 0.02 ms |
| **宿主侧合计** | **~1 ms** |

剩下的约 20 ms 是 Android `input` 命令自身要拉起一个 JVM，客户端绕不过去（直接写 evdev 需要 root）。

**显示段。** 每帧带 8 字节的宿主发送时间戳，面板用同一台机器的时钟相减，得到真实的"宿主发出 → 上屏"延迟，直接显示在 HUD 的"延迟"一行。

实测传输段（设备编码 → adb → 宿主 → 接收端）：**p50 = 0 ms，p90 = 1 ms**。码流是 1 个 I 帧 + 155 个 P 帧、**没有 B 帧**，所以解码器不需要为重排缓存画面。

解码队列的上限也从 24 帧降到 6 帧：120 fps 下 24 帧的积压就是 200 ms，而 6 帧只留一帧的余量。

## HUD 里的"合并"和"中断"

`信息` 选"详细"时，画面右上角显示的是：

```
94 fps
720×1582
延迟 18 ms
上屏 1171 · 合并 177
中断 0 · 重同步 0
```

这两个数字以前合成一个"丢帧"，看起来像画面受损，其实性质完全不同：

- **合并**（无害）——解码比上屏快，新的画面到了而旧的还没画，就用新的覆盖旧的。这正是压低延迟的规则：补画积压只会显示"已经发生过的动作"。合并多少不影响观感，只说明解码跑在绘制节奏前面。
- **中断**（真有影响）——解码器堵住了，编码帧在**解码前**被丢弃。H.264 的 P 帧参考之前的画面，丢一帧会破坏参考链，画面会拖影直到下一个关键帧。所以每发生一次中断都会立刻向宿主请求关键帧重同步，`重同步` 计数随之增加。

健康状态下 `中断` 应当恒为 0；一旦不是 0，说明解码跟不上，可以调低分辨率（面板连接的 `width`）或码率。

## 画面适配为什么用 JS 算，而不是 CSS

三种适配模式（适应窗口 / 宽度铺满 / 原始像素）的尺寸是在 JS 里算出来的，不是交给 CSS 百分比。

原因是这里的百分比**根本无法解析**：canvas 在一个收缩到内容的 flex 外壳里，外壳又在一个居中的 flex 舞台里。于是 `max-height:100%` 找不到确定的高度可依（解析成 `none`），`width:100%` 解析成外壳自己的内容宽度（也就是原始宽度）。结果就是"适应窗口"和"宽度铺满"**静默失效**——画布保持 720×1582 原始尺寸，撑破面板，只能滚动。

现在面板用 `ResizeObserver` 量出舞台的内容盒，从设备真实尺寸（SPS 给出）按模式算缩放比，再把像素宽高写在外壳上。这样三种模式都成立，边框装饰也正好贴住画面。

这个修法有测试守住：`test/fit-size.test.mjs` 验算尺寸数学，`test/fit-render.test.mjs` 用 **无头 Chrome 加载真实的样式表与真实的计算函数**，量出每种模式下的实际画布尺寸——纯 CSS 的版本正是这样才被抓住的，只测数字发现不了"组合起来不生效"。

## 两种传输：WebSocket，以及 fetch 回退

面板优先用 WebSocket 收流：一条消息一个 access unit，没有额外分帧开销。

但**WebSocket 不总是能连**。DSH Desktop 把界面放在自定义协议 `dsh-app://` 下，页面的 `window.location.host` 不是任何 socket 能拨通的地址——那里只有 `fetch()` 能穿过 IPC 桥到达本机监听端口。表现就是：面板能列出设备、点击也有反应，但画面永远停在"正在重连"。

所以流走两条路：

| 传输 | 何时用 | 形式 |
|---|---|---|
| WebSocket | 默认，能连上时 | 一条二进制消息 = 一个 access unit |
| `fetch` 流 | 连不上 / 被 CSP 拦下时自动切换 | `[1字节类型][4字节长度][负载]`，类型 0=JSON、1=H.264 |

地址不再从 `window.location` 猜：宿主在 `state` 里报告真实的 `origin`（来自 `webServer.getOrigin()`），那是 Web 与 Desktop 两种载体下都成立的地址。回退用的 HTTP 路径故意写成相对路径，由页面的基准 URL 解析——这正是 Desktop 的 IPC 桥会转发的形式。

两种方式共用同一套解码与绘制代码，所以画面行为没有任何差别。

## 边框与显示选项：都在功能按钮里

工具条只有一行：**设备名 ▾ · 返回 · 主屏 · 最近任务 · 截图 · 功能**。

五个按钮的图标都画在同一套 16×16 网格、同一描边宽度（1.5），按钮也都是同一个 27px 方块。之前有三处不一致：主屏用的是 `⌂` 文字字符（字体粗细和箭头不同）、功能按钮用 14px/1.2 描边的图形（显得小一号）、功能按钮多挂了一个 10px 箭头（把它撑到 41px 宽，图标被挤得偏左）。现在统一了，功能按钮靠图标本身和按下状态表达"可展开"。

滚动移进了功能菜单：它是这排里最少用的，而面板通常只有 340px 宽（工具条在 320px 下也不溢出）。

所有不是"点、输、滚"的东西都在最后那颗**功能按钮**的下拉里 —— 设备操作与显示选项合并成一张菜单，而不是并排两个控件：

```
设备操作
  返回 / 主屏 / 最近任务 / 电源键 / 截图并保存
  向上滚动 / 向下滚动
  复制界面层级 / 输入文字…
画面适配    适应窗口 · 宽度铺满 · 原始像素
设备边框    无边框 · 圆角 · 手机外框
背景        跟随面板 · 棋盘 · 纯黑
信息        不显示 · 帧率 · 详细
```

两个下拉各自贴着自己的按钮展开：设备列表锚在左边的设备按钮（左对齐），功能菜单锚在右边的功能按钮（右对齐）。早先两个都用 `right:6px`，于是设备列表会飘到功能按钮下面。

选择会持久化（`localStorage`），下次打开侧边栏还是你离开时的样子。合并的理由很实际：面板宽度通常只有三百来像素，两排控件会把设备画面挤没。

## 安装

```sh
node tools/install.mjs            # 链接进当前 profile 并挂载
node tools/install.mjs --dry-run  # 只看会改什么
node tools/install.mjs --uninstall
```

安装脚本会把同类插件（例如 `@zseven-w/dsh-android`）从 `bundles` 里撤下：两者注册同名的 `android_*` 工具，工具注册表不接受重名，不能同时挂载。

挂载新的 host 插件需要重启 DSH 一次；之后 profile 的 bundles 与补丁会热重载。

## 要求

- **Node ≥ 20**。
- **adb**，来自 Android SDK platform-tools。解析顺序：`$ADB` → `PATH` → `$ANDROID_HOME` / `$ANDROID_SDK_ROOT` → 各平台默认 SDK 目录。
- **一台设备**：任意模拟器，或开启了 USB 调试的手机。`emulator` 只在用 `android_boot` 传 AVD 名时才需要。

没有 adb 或没有设备都不会让插件加载失败：20 个工具照常注册，每次调用都会说明缺什么、下一步该做什么。

## 工具

| 工具 | 作用 |
|---|---|
| `android_devices` | 列出可见设备与可启动的 AVD，含型号、Android 版本、API、状态 |
| `android_boot` | 接入现有设备，或按 AVD 名启动模拟器并等待开机完成 |
| `android_shutdown` | 停止串流；模拟器顺带关机，真机绝不关机 |
| `android_screenshot` | 截图为 PNG |
| `android_ui_tree` | 导出控件层级（可按 filter 收窄） |
| `android_find_text` | 按文字定位控件 |
| `android_ui_rows` | 把列表读成"行"，附解析出的计数器 |
| `android_interact` | tap / type / button / gesture / scroll |
| `android_tap_element` | 按 resource-id 或文字点击，可带 expect_text 校验 |
| `android_tap_text` | 按文字点击 |
| `android_tap_row` | 在某一可见行内按相对位置点击，可用 expect_count 校验 |
| `android_wait_for` | 等文字出现或消失，给动作做同步 |
| `android_list_apps` | 列出已安装包 |
| `android_launch_app` | 启动应用 |
| `android_app_info` | 读包的版本、SDK、路径、安装时间、是否在运行 |
| `android_processes` | 列出进程 |
| `android_logs` | 读 logcat（snapshot / follow 两种有界模式） |
| `android_meminfo` | 读 PSS 与 App Summary 分解 |
| `android_backtrace` | 抓堆栈，降级到崩溃缓冲时明确标注 engine |
| `android_build_run` | Gradle 构建 → 安装 → 启动 |

两条贯穿全体的约定：

- **`serial` 可省略，但绝不猜。** 一台设备时可省；两台时调用失败并列出两台，因为真机上每次点击都有后果。
- **失败说下一步该做什么。** "adb 未找到"给出安装命令，"unauthorized"指向那个 USB 调试弹窗，选择器没匹配上会列出能匹配的标签。

## 测试

```sh
npm test
```

- `test/annexb.test.mjs` —— 用**真实设备抓下来的码流**检验切分器：各种分块尺寸必须切出逐字节一致的同一结果，并以 `ffprobe` 解出的帧数作为独立对照（144 个 access unit = 144 帧）。
- `test/websocket.test.mjs` —— 用手写的 RFC 6455 服务端对接 Node 内置客户端：3 MB 分片消息、掩码、JSON 控制帧、连接复用。
- `test/host.test.mjs` —— 用替身 Cordis 上下文加载 host 半，确认 20 个工具、路由、upgrade 通道都注册，且卸载后不残留。

## 结构

### 串流的生命周期

一个会话活过任意一个观众：面板可能因为切会话、折叠侧栏而卸载，编码器不该为此反复重启。所以最后一个订阅者离开后，编码器在 90 秒宽限期后释放；**但那只是暂停，不是终结**——下一个订阅者会让它从头恢复（重新读分辨率、重新等 SPS）。

这条区分很重要。早先的实现把停止当成永久的：闲置 90 秒后，宿主一直返回那个已经死掉的会话，每次重连都挂到一个拒绝启动的对象上，面板于是永远停在"正在重连"。只有插件卸载才真正 `dispose()`。`test/stream-lifecycle.test.mjs` 盯住这条契约：开始→停止→重连（必须有帧）→再停止→再重连（仍然必须有帧）→dispose（必须保持停止）。

客户端还有一个**卡顿看门狗**：连接健康但 3 秒没有任何字节，就先要一个关键帧；再一个周期仍无数据，就主动断开重连。因为"编码器死了但 socket 还开着"这种事线上不会有任何报错，只会看到一张定格的画面。

```
lib/
  index.js       host 入口：路由、串流 upgrade、工具注册
  adb.js         adb 定位与调用
  annexb.js      Annex-B → access unit（方案A 的核心解析）
  stream.js      单台设备的实时串流会话
  websocket.js   最小 RFC 6455 服务端
  devices.js     设备发现与目标解析
  device-ops.js  看屏与触屏操作
  tools.js       20 个 android_* 工具
  build.js       Gradle 构建 → 安装 → 启动
  client.js      侧边栏面板与合并的功能菜单
```

## 许可

MIT
