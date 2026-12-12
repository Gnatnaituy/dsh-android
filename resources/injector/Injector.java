package dsh;

import android.os.IBinder;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Method;

/**
 * A persistent touch injector, run on the device by the host plugin.
 *
 * Why this exists: every touch event injected through the `input` shell command
 * costs a JVM launch on the device (~33 ms), which caps a live drag at about
 * 30 updates a second. Writing evdev directly is fast but shell users cannot open
 * /dev/input or /dev/uinput on a production build, and there is no root. This
 * process takes the only remaining path — the same input-service binder call that
 * `input` itself uses — and keeps one JVM alive for the whole session.
 *
 * MEASURED on a PKB110 (Android 17): 0.64 ms per event, ~1550 events/s, against
 * 33 ms and ~30 events/s for `input motionevent`.
 *
 * Protocol: one command per line on stdin, replies on stdout.
 *
 *   D <x> <y>   pointer down      M <x> <y>   pointer move
 *   U <x> <y>   pointer up        T <x> <y>   tap (down + up)
 *   P           ping → PONG       Q           quit
 *
 * Answers "READY" once the input service is bound, and "ERR <message>" if an
 * injection fails, so the host can fall back instead of silently losing touches.
 *
 * The coordinates are device pixels; the host converts from picture fractions.
 * This is a development tool, so it makes no attempt to hide itself: it runs as
 * the `shell` user, exactly like `adb shell input`.
 */
public final class Injector {
  /**
   * INJECT_INPUT_EVENT_MODE_ASYNC: do not block on the app's input queue.
   *
   * The three modes are ASYNC = 0, WAIT_FOR_RESULT = 1, WAIT_FOR_FINISH = 2. This
   * used to be 2, which blocks until the event has finished dispatching — up to the
   * injection timeout when the app's input queue is stuck, defeating the point of a
   * low-latency injector.
   */
  private static final int INJECT_ASYNC = 0;

  private static Object inputManager;
  private static Method inject;
  private static long downTime = 0;
  private static boolean reportedError = false;
  private static String lastError = "";
  /** Whether a finger is currently down, so it can always be lifted on exit. */
  private static boolean pressed = false;
  private static float lastX = 0.5f;
  private static float lastY = 0.5f;

  public static void main(String[] args) throws Exception {
    if (!bind()) {
      System.out.println("ERR no input service");
      System.out.flush();
      return;
    }
    System.out.println("READY");
    System.out.flush();

    BufferedReader reader = new BufferedReader(new InputStreamReader(System.in));
    String line;
    while ((line = reader.readLine()) != null) {
      String text = line.trim();
      if (text.isEmpty()) {
        continue;
      }
      char op = text.charAt(0);
      if (op == 'Q') {
        break;
      }
      if (op == 'P') {
        System.out.println("PONG");
        System.out.flush();
        continue;
      }
      String[] parts = text.substring(1).trim().split("\\s+");
      if (parts.length < 2) {
        continue;
      }
      float x;
      float y;
      try {
        x = Float.parseFloat(parts[0]);
        y = Float.parseFloat(parts[1]);
      } catch (NumberFormatException error) {
        continue;
      }
      if (op == 'T') {
        long now = SystemClock.uptimeMillis();
        send(MotionEvent.ACTION_DOWN, x, y, now, now);
        send(MotionEvent.ACTION_UP, x, y, now, SystemClock.uptimeMillis());
        continue;
      }
      long now = SystemClock.uptimeMillis();
      int action;
      if (op == 'D') {
        downTime = now;
        action = MotionEvent.ACTION_DOWN;
      } else if (op == 'M') {
        action = MotionEvent.ACTION_MOVE;
      } else if (op == 'U') {
        action = MotionEvent.ACTION_UP;
      } else {
        continue;
      }
      if (action == MotionEvent.ACTION_DOWN) {
        pressed = true;
      } else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
        pressed = false;
      }
      lastX = x;
      lastY = y;
      send(action, x, y, downTime, now);
    }
    // Leaving with a finger down would leave the device holding a touch until it is
    // interrupted, so the gesture is cancelled at its last position first.
    if (pressed) {
      long now = SystemClock.uptimeMillis();
      send(MotionEvent.ACTION_CANCEL, lastX, lastY, downTime, now);
      pressed = false;
    }
  }

  /** Bind the input service and resolve the inject method. */
  private static boolean bind() {
    try {
      Class<?> serviceManager = Class.forName("android.os.ServiceManager");
      Method getService = serviceManager.getMethod("getService", String.class);
      IBinder binder = (IBinder) getService.invoke(null, "input");
      if (binder == null) {
        return false;
      }
      Class<?> stub = Class.forName("android.hardware.input.IInputManager$Stub");
      Method asInterface = stub.getMethod("asInterface", IBinder.class);
      inputManager = asInterface.invoke(null, binder);
      if (inputManager == null) {
        return false;
      }
      inject = inputManager.getClass().getMethod("injectInputEvent", InputEvent.class, int.class);
      return true;
    } catch (Throwable error) {
      return false;
    }
  }

  /** Build and inject one motion event. */
  private static void send(int action, float x, float y, long down, long at) {
    try {
      MotionEvent event = MotionEvent.obtain(down, at, action, x, y, 0);
      event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
      inject.invoke(inputManager, event, INJECT_ASYNC);
      event.recycle();
    } catch (Throwable error) {
      // Report once per distinct failure: a device that refuses injection would
      // otherwise flood the pipe, but a different failure must still be visible.
      String message = error.getClass().getSimpleName() + ": " + error.getMessage();
      if (!reportedError || !message.equals(lastError)) {
        reportedError = true;
        lastError = message;
        System.out.println("ERR " + message);
        System.out.flush();
      }
    }
  }
}
