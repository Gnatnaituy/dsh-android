# dsh-android

一台真实的 Android 设备，放在 DeepSeek Harness 的对话旁边 —— 模拟器或 USB 手机都行，全部通过 `adb` 驱动。

- **实时画面**：设备硬件 H.264 编码器直出码流，浏览器 `WebCodecs` 解码上屏。不转码、不重封装。
- **可操作的侧边栏面板**：鼠标点按、拖动、按键直接作用到设备；代理用工具做的也是同一套操作。
- **20 个 `android_*` 工具**：查设备、点按、输入、读界面树、读日志、看内存、构建安装并启动。
- **合并的功能按钮**：设备操作与显示选项（适配、边框、背景、信息）在同一张下拉菜单里。

## 画面链路

设备侧的硬件编码器直接产出 H.264，`screenrecord` 把码流写到 stdout，宿主切成 access unit 原样转发，浏览器用 `VideoDecoder` 解码到 canvas。

```
adb exec-out screenrecord --output-format=h264 -   →  stdout 上的 Annex-B 原始码流
         │
         ├─ AnnexBSplitter   按 NAL 类型把一个画面切成一个 access unit
         ├─ SPS 解析         得出 codec 字符串与编码尺寸
         └─ WebSocket / fetch 原样下发
                                  ↓
                           VideoDecoder（optimizeForLatency）
                                  ↓
                                 canvas
```

链路上没有任何一处转码：线上传的字节就是编码器的输出，浏览器按媒体元素的方式消费它。

实测（1256×2760、120Hz 的手机，720px 宽串流）：**约 116 fps，约 660 KB/s**。码流结构是 1 个 I 帧 + 155 个 P 帧、**没有 B 帧**，所以解码器不需要为重排缓存画面。

### 几个决定观感的细节

- `--output-format=h264 -` 是**流**而不是文件：第一帧只花一次 adb 握手，不用等一段录像写完。
- `screenrecord` 不接受 `WIDTHx0`，所以先读一次真实分辨率，再按比例算高度，并保持偶数（部分硬件编码器拒绝奇数尺寸）。
- 解码器设 `optimizeForLatency: true`，且**不**给 `description` —— 没有它就是 Annex-B，设备内联的 SPS/PPS 直接可用，不必编造 avcC。
- **新帧覆盖旧帧**：解码完的多帧只画最后一帧。补画积压只会显示"已经发生过的动作"。
- 解码积压上限 6 帧：120 fps 下 24 帧的积压就是 200 ms，而 6 帧只留一帧的余量。
- **中途加入先等关键帧**：新观众的解码器必须先看到 IDR。宿主会为它请求一次关键帧，并在那个关键帧到达前扣住 delta 帧；面板同样自保——解码器重建后未见关键帧前直接丢弃 delta。重放"最新画面"是错误的：那几乎总是 P 帧，解码器会报 `A key frame is required after configure()`。

### 每帧带时间戳

宿主给每个 access unit 前缀 8 字节的发送时间（epoch 毫秒），并在 `configure` 里声明。面板与宿主同机，相减即得真实的"宿主发出 → 上屏"延迟，显示在 HUD 的"延迟"一行。实测传输段：**p50 = 0 ms，p90 = 1 ms**。

## 触摸注入

拖动要跟着鼠标走，就必须把触摸拆成增量事件（down / move… / up）逐条注入，而不是一条 `swipe` 打完整段手势。

### 为什么不用 sendevent

`sendevent` 直写 evdev 只需亚毫秒，但在量产设备上无根做不到：

| 途径 | 结果 |
|---|---|
| `sendevent /dev/input/eventX` | 拒绝 —— SELinux 禁止 shell 写 `input_device` |
| `/dev/uinput`（创建虚拟触摸设备） | 打不开 —— shell 虽在 `net_bt_admin` 组内，SELinux 仍拒绝 |
| `su` / `adb root` | 量产版本不可用，`SELinux: Enforcing` |

### 常驻注入进程

贵的不是 binder 调用，而是每次调用外面的 JVM：`input motionevent` 每条命令都要在设备上启动一个 `app_process`（约 33 ms），所以只能到约 30 次/秒。

做法是**只启动一次**：一个常驻的 `app_process` 持有输入服务的 binder 连接，宿主把事件写进它的 stdin。

| 方式 | 每次触摸 | 吞吐 |
|---|---|---|
| `input motionevent` | 33 ms | ~30/s |
| 常驻注入进程 | **0.64 ms** | **~1550/s** |

实现要点：

- `resources/injector/Injector.java` 通过反射拿到 `android.hardware.input.IInputManager` —— 与 `input` 命令同一条路，所以 shell 有权调用；`app_process` 也不受隐藏 API 限制。
- 编译为 `resources/injector/injector.dex`（约 4 KB）随包分发，安装无需任何工具链；`node tools/build-injector.mjs` 可从源码重建，`--check` 校验仓库里的 dex 是否过期。
- 启动时若设备已有同尺寸的 dex 就不重复推送；协议是行文本（`D/M/U/T <x> <y>`、`P` ping、`Q` 退出），异常回 `ERR <msg>`。
- 注入器起不来时**自动回退**到 `input motionevent`，只是回到 30Hz。
- 后端在串流接入时通过 `{type:"touch"}` 告知面板，HUD 的"触摸"一行显示当前是「注入」还是「回退」。

### 拖动

- 按下后**立即**发 `DOWN`（或按住/移动超过阈值时接管），画面立刻进入按下态
- 移动按节流推送：走注入器时 8 ms（约 125Hz），回退路径 33 ms（约 30Hz），只保留最新位置
- 松开发 `UP`

实测：一次 0.76 秒的拖动中，面板收到 **68 帧**（间隔 13–20 ms），即拖动期间画面以约 50–75 fps 跟随。

**点击没有降级**：手势要"移动超过阈值"或"按住 40 ms"才接管触摸，所以一次快速点击仍然只是**一条** `input tap`。

两处兜底防止设备卡在"按住"状态：手势开始后 2.5 秒无事件自动补发 `UP`；面板卸载时在最后位置补发 `UP`。

## 输入延迟

面板的"操作延迟"分两段。

**输入段。** 点击不重新枚举设备：串流绑定的那台就是目标。命令写进**常驻 `adb shell`**（注入器就绪时则写注入进程），面板接入串流时预热 shell、屏幕尺寸与注入器，所以首个点击也不付冷启动代价。宿主侧一次点击约 **1 ms**；设备侧由注入器在 0.64 ms 内完成注入。

**显示段。** 每帧的时间戳给出真实的宿主→上屏延迟（见上）。解码积压上限 6 帧，避免排队制造的陈旧画面。

## HUD

`信息` 选"详细"时画面右上角显示：

```
94 fps
720×1582
延迟 18 ms
上屏 1171 · 合并 177
触摸 注入
中断 0 · 重同步 0
```

- **合并**（无害）——解码比上屏快，新画面到了而旧的还没画，就用新的覆盖旧的。这是压低延迟的规则，只说明解码跑在绘制节奏前面。
- **中断**（有影响）——解码器堵住了，编码帧在**解码前**被丢弃。H.264 的 P 帧参考之前的画面，丢一帧会破坏参考链，画面会拖影到下一个关键帧。因此每次中断都立刻向宿主请求关键帧重同步，`重同步` 计数随之增加。

健康状态下 `中断` 恒为 0；一旦不是 0，说明解码跟不上，可以调低分辨率或码率。

## 无线连接

USB 线把手机拴在一个位置，所以插件可以把 adb 交给局域网：在设备下拉里选「启用无线连接」（只在还没有无线设备时出现）。之后**选择设备就是选择连接方式**——列表里同一台手机按连接方式各占一行，点 USB 那一行就走线，点 Wi-Fi 那一行走网。

做法是标准的 adb 流程：

1. 读手机在 Wi-Fi 上的地址（`ip -4 addr show wlan0`，不通时回退到路由表与 DHCP 属性）
2. `adb tcpip 5555` —— adbd 重启，改为监听 TCP 端口
3. `adb connect <手机IP>:5555` —— 之后的命令、串流、注入全部走网络

实测同一台手机：

| | USB | 局域网 |
|---|---|---|
| 串流帧率 | 110 fps | **110 fps** |
| 码率 | 0.3 Mbps | 0.3 Mbps |
| 常驻 shell 往返 | 3.6 ms | **10.6 ms** |

画面完全没有损失；代价是输入通路的往返多了约 7 ms（Wi-Fi 省电模式还会带来抖动）。注入器的事件是单向写入，所以实际输入延迟增加约 5 ms。

几点行为：

- **两种传输可以同时存在**：插着线又启用了无线时，同一台手机在设备列表里会出现两次（分别标「USB」与「Wi-Fi」）。面板会把当前选中的那台传给宿主，因此每个设备的状态（息屏、原生宽度）不会被猜错。
- **断开无线**走 `adb usb`，让 adbd 重新服务 USB —— 这条命令会切断它自己所在的 TCP 连接，所以失败是预期的。
- **自动重连**：面板记住上次的无线地址，加载时如果它不在设备列表里（DSH 重启、Wi-Fi 短暂断开、adbd 被重启），会自动 `adb connect` 一次。
- 手机换了 IP（DHCP 变动）时自动重连会失败，插回 USB 重新启用一次即可。

安全上，端口 5555 只在局域网内可达，且仍需要已授权的 adb 密钥；同一网络内的其他机器连不上未授权的主机。

## 手机屏幕黑着，电脑照常使用

`功能 → 屏幕 → 息屏使用` 让手机面板变黑，而画面与操作照常。

真正把显示**断电**在这台设备上做不到：`KEYCODE_SLEEP` 会同时锁屏，串流随后拍到的是锁屏时钟，应用已经不在前台了。实测那帧的亮度是 16（暗色 AOD 时钟），而不是设置界面。

亮度是另一回事——它只驱动面板背光，不影响合成。实测同一帧在亮度 0 和正常亮度下捕获结果一致：

| | 截图 YAVG | 码流 YAVG |
|---|---|---|
| 正常亮度 | 226.96 | 226.55 |
| 亮度 0 | 226.96 | 226.55 |

所以「息屏使用」做的是：

- `screen_brightness_mode 0`（关自适应，否则系统会立刻把亮度调回去）
- `screen_brightness 0`（面板背光归零）
- `svc power stayon true`（USB 供电时保持唤醒，锁屏就不会出现）

切换关闭时会**恢复原来的**亮度、自适应模式与唤醒策略；插件卸载时也会统一恢复——把手机留在零亮度且没有可见界面是个不该出现的状态。`test/dim-screen.test.mjs` 守着这条恢复契约。

几点说明：

- 显示在技术上仍是**点亮**状态（只是背光为 0），所以比真正灭屏多一点耗电，但远小于正常使用。
- OLED 屏上接近纯黑；LCD 屏因为背光常亮，会是深灰。
- 不要按手机电源键——那会真正锁屏，串流就变成锁屏画面了。
- 这是**内存态**：宿主正常卸载会恢复，进程被强杀则不会。

## 清晰度

码流宽度按**画面在屏幕上的物理像素**决定，而不是固定值。在 Retina 屏上，一个 344 CSS px 宽的面板就是 688 物理像素：720 宽的码流一旦被铺到更宽的位置就会被放大，看起来发糊。

`功能 → 画质` 有四个选择：

| 选项 | 请求宽度 |
|---|---|
| 自动（默认） | 画面 CSS 宽 × `devicePixelRatio`，再留 5% 余量，上限是设备原生宽度 |
| 720 宽 | 固定 720，省带宽 |
| 1080 宽 | 固定 1080 |
| 原生 | 设备全分辨率（1256） |

实测同一台设备，原生分辨率下**帧率完全不变**，码率只从 1.7 Mbps 涨到 3.2 Mbps：

| 编码尺寸 | 2 秒帧数 | 码率 |
|---|---|---|
| 720×1582 | 240 | 1.7 Mbps |
| 1080×2376 | 239 | 3.0 Mbps |
| 1256×2760（原生） | 239 | 3.2 Mbps |

窗口尺寸或画质变化时，面板会按需重启编码器切到新宽度：变化小于 10% 不动作，连续拖动窗口只合并成一次切换（500 ms 防抖），避免反复重配。

### 设备端编码器的 pid 文件

文件名带**宿主进程 id**（`/data/local/tmp/dsh-screenrecord-<serial>-<pid>.pid`）。两个宿主进程可能同时驱动同一台设备（一个正在运行的 DSH 加一个测试），若共用一个文件名，双方会互相读到对方的 pid、互相杀掉编码器，表现成每 600 ms 重启一次。启动时的"杀旧 + 记录新 pid"在同一个设备端 shell 里原子完成，避免异步释放误杀刚启动的编码器。

## 画面适配

三种模式（适应窗口 / 宽度铺满 / 原始像素）的尺寸在 JS 里算，而不是交给 CSS 百分比：canvas 在一个收缩到内容的 flex 外壳里、外壳又在居中的 flex 舞台里，`max-height:100%` 找不到确定高度可依（解析成 `none`），`width:100%` 解析成外壳自己的内容宽度。

面板用 `ResizeObserver` 量出舞台的内容盒，从设备真实尺寸（SPS 给出）按模式算缩放比，再把像素宽高写在外壳上。边框装饰因此正好贴住画面。

`test/fit-size.test.mjs` 验算尺寸数学，`test/fit-render.test.mjs` 用无头 Chrome 加载真实样式表量出每种模式的实际画布尺寸。

## 两种传输

| 传输 | 何时用 | 形式 |
|---|---|---|
| WebSocket | 默认 | 一条二进制消息 = 一个 access unit |
| `fetch` 流 | 连不上 / 被 CSP 拦下时自动切换 | `[1字节类型][4字节长度][负载]`，类型 0=JSON、1=H.264 |

WebSocket 不总是能连：DSH Desktop 把界面放在自定义协议 `dsh-app://` 下，页面的 `window.location.host` 不是任何 socket 能拨通的地址，只有 `fetch()` 能穿过 IPC 桥到达本机监听端口。

地址不从 `window.location` 猜：宿主在 `state` 里报告真实 `origin`（来自 `webServer.getOrigin()`）。回退用的 HTTP 路径故意写成相对路径，由页面的基准 URL 解析，这正是 Desktop 的 IPC 桥会转发的形式。两种方式共用同一套解码与绘制代码。

## 工具条与显示选项

工具条只有一行：**设备名 ▾ · 返回 · 主屏 · 最近任务 · 截图 · 功能**。

五个按钮用同一套 16×16 网格、1.5 描边、同一个 27px 方块。滚动属于低频操作，放在功能菜单里 —— 面板通常只有 340px 宽，工具条在 320px 下也不溢出。

所有不是"点、输、滚"的东西都在最后那颗**功能按钮**的下拉里：

```
设备操作
  返回 / 主屏 / 最近任务 / 电源键 / 截图并保存
  复制界面层级 / 输入文字…
屏幕        息屏使用 / 恢复正常亮度
画质        自动 · 720 宽 · 1080 宽 · 原生
画面适配    适应窗口 · 宽度铺满 · 原始像素
设备边框    无边框 · 圆角 · 手机外框
背景        跟随面板 · 棋盘 · 纯黑
信息        不显示 · 帧率 · 详细
```

设备下拉里每台设备按连接方式各占一行（`· USB` / `· Wi-Fi` / `· 模拟器`），选中哪一行就用哪种传输，不再有单独的连接方式开关。两个下拉各自贴着自己的按钮展开：设备列表锚在左边设备按钮（左对齐），功能菜单锚在右边功能按钮（右对齐）。设备下拉的**宽度取自设备按钮的实测宽度**（`ResizeObserver` 跟随面板缩放），所以列表和选择器严丝合缝；`test/menu-width.test.mjs` 用真实样式表在无头 Chrome 里量这个几何关系。选择持久化在 `localStorage`。

## 安装

```sh
node tools/install.mjs            # 链接进当前 profile 并挂载
node tools/install.mjs --dry-run  # 只看会改什么
node tools/install.mjs --uninstall
```

安装脚本会把注册同名 `android_*` 工具的插件从 `bundles` 里撤下（工具注册表不接受重名）。挂载新的 host 插件需要重启 DSH 一次；之后 profile 的 bundles 与补丁会热重载。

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

## 串流生命周期

一个会话活过任意一个观众：面板可能因为切会话、折叠侧栏而卸载，编码器不该为此反复重启。最后一个订阅者离开后，编码器在 90 秒后释放，但那只是**暂停**——下一个订阅者会让它从头恢复（重新读分辨率、重新等 SPS）。只有插件卸载才真正 `dispose()`。`test/stream-lifecycle.test.mjs` 守住这条契约。

客户端有一个**卡顿看门狗**：连接健康但 3 秒没有任何字节，就先要一个关键帧；再一个周期仍无数据，就主动断开重连 —— "编码器死了但 socket 还开着"不会有任何报错，只会看到一张定格画面。

设备端编码器不会随本地 adb 客户端一起消失，所以每次启动把 pid 写到 `/data/local/tmp/dsh-screenrecord-<serial>-<pid>.pid`，停止时校验 `/proc/<pid>/cmdline` 含 `screenrecord` 后再精确 kill。`test/encoder-lifecycle.test.mjs` 确认启停循环后设备上不残留编码器。

## 测试

```sh
npm test
```

19 套，全部可对着真机跑（没有设备时相关套件自动降级为结构检查）：

| 套件 | 内容 |
|---|---|
| `annexb` | 切分器在任意分块尺寸下逐字节一致，以 `ffprobe` 帧数为独立对照 |
| `websocket` | 手写 RFC 6455 服务端：分片、掩码、控制帧、连接复用 |
| `host` / `http-stream` | 工具与路由注册、HTTP 流分帧 |
| `stream-lifecycle` | 停止可恢复、`dispose` 终态 |
| `encoder-lifecycle` | 设备端编码器随会话启停，不残留 |
| `fit-size` / `fit-render` | 适配尺寸数学；真实样式表在无头 Chrome 中量出的实际尺寸 |
| `stream-width` | 画质宽度按物理像素计算、受设备原生宽度封顶、始终为偶数 |
| `dim-screen` | 息屏只改亮度不改画面；亮度、自适应、唤醒策略都能完整恢复 |
| `wireless` | USB ↔ 局域网双向切换、无线下命令可用、坏地址会报错 |
| `toolbar-layout` | 工具条在 320–420px 下不溢出、按钮与图标同尺寸 |
| `menu-width` | 设备下拉与选择器等宽同左边缘，面板缩放后仍然对齐 |
| `decoder-budget` | 合并与中断分开计数，中断会请求关键帧 |
| `latency-stamp` | 时间戳协商与延迟测量，未协商的旧宿主仍可解码 |
| `keyframe-gate` | 中途加入只收关键帧及之后的单元；面板丢弃关键帧前的 delta |
| `input-path` / `drag-path` | 点击与拖动不重新枚举设备、同像素不重发、松开必落 UP |
| `injector` | 注入器启动、400 事件写入耗时、拖动确实改变画面 |

## 结构

```
lib/
  index.js          host 入口：路由、串流 upgrade、输入方法、工具注册
  adb.js            adb 定位与调用
  annexb.js         Annex-B → access unit
  stream.js         单台设备的实时串流会话（含设备端编码器的 pid 管理）
  websocket.js      最小 RFC 6455 服务端
  devices.js        设备发现与目标解析
  device-ops.js     看屏与触屏操作
  input-channel.js  常驻 adb shell 输入通道、拖动会话
  touch-injector.js 设备端注入进程的宿主侧会话
  tools.js          20 个 android_* 工具
  build.js          Gradle 构建 → 安装 → 启动
  client.js         侧边栏面板：解码、拖动、合并的功能菜单
resources/injector/ Injector.java 与预编译的 injector.dex
tools/
  install.mjs       装入 profile
  build-injector.mjs 重建注入器 dex
```

## 许可

MIT
