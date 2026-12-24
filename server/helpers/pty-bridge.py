#!/usr/bin/env python3
"""Run a command on a real pseudo terminal and relay it over plain pipes.

    pty-bridge.py [--size COLSxROWS] [--stderr-pipe] -- command [arg...]

  stdin  -> terminal input, raw bytes
  stdout <- terminal output, raw bytes
  fd 3   -> resize commands, one per line: "<cols> <rows>\\n" (optional)

--size sets the window size before the command starts. --stderr-pipe keeps the command's
stderr on this process's stderr instead of the terminal, so a caller can tell the command's
own diagnostics (ssh: "Permission denied") from what the session prints.

The helper exits with the command's status (128+N when signal N killed it). The command gets
its own session; its process group is killed when stdin closes or on SIGTERM/SIGHUP/SIGINT,
and the kernel hangs the terminal up if this helper itself is killed. Python stdlib only.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

CONTROL_FD = 3
CHUNK = 65536
# Stop reading the caller while this much input is waiting for the terminal.
HIGH_WATER = 1 << 20
# The same for output, but short: what waits here is printed after a Ctrl+C.
OUT_HIGH_WATER = 1 << 16
# The kernel hands out terminal output about 4 KiB at a time. After a full piece the rest of the
# same redraw is a moment away: wait this long for it, so that it leaves as one piece.
PTY_PIECE = 4095
MORE_WAIT = 0.002
MAX_DIM = 1000


def parse_size(cols, rows):
    try:
        c, r = int(cols), int(rows)
    except ValueError:
        return None
    return (c, r) if 1 <= c <= MAX_DIM and 1 <= r <= MAX_DIM else None


def set_size(fd, size):
    cols, rows = size
    try:
        # The kernel sends SIGWINCH to the terminal's foreground process group.
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def usage():
    sys.stderr.write("usage: pty-bridge.py [--size COLSxROWS] [--stderr-pipe] -- command [arg...]\n")
    sys.exit(64)


def parse_args(argv):
    size = None
    stderr_pipe = False
    i = 0
    while i < len(argv) and argv[i] != "--":
        arg = argv[i]
        if arg == "--stderr-pipe":
            stderr_pipe = True
        elif arg == "--size" and i + 1 < len(argv):
            i += 1
            size = parse_size(*argv[i].partition("x")[::2])
            if size is None:
                usage()
        else:
            usage()
        i += 1
    command = argv[i + 1:]
    if i >= len(argv) or not command:
        usage()
    return size, stderr_pipe, command


def has_fd(fd):
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False


def exit_code(status):
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


def main():
    size, stderr_pipe, command = parse_args(sys.argv[1:])
    control = CONTROL_FD if has_fd(CONTROL_FD) else None
    saved_stderr = os.dup(2) if stderr_pipe else None

    pid, master = pty.fork()
    if pid == 0:
        # Child: session leader with the pty slave as fds 0-2 and controlling terminal.
        try:
            if size:
                set_size(0, size)
            if saved_stderr is not None:
                os.dup2(saved_stderr, 2)
            # Nothing but the terminal (and stderr) leaks into the command.
            os.closerange(3, 256)
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            os.execvp(command[0], command)
        except OSError as e:
            os.write(2, ("pty-bridge: cannot run %s: %s\n" % (command[0], e.strerror)).encode())
        os._exit(127)

    if saved_stderr is not None:
        os.close(saved_stderr)

    # Signals wake the select loop through a pipe; SIGPIPE becomes an EPIPE error instead.
    wake_r, wake_w = os.pipe()
    for fd in (wake_r, wake_w, master, 0, 1):
        os.set_blocking(fd, False)
    if control is not None:
        os.set_blocking(control, False)
    signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGCHLD):
        signal.signal(sig, lambda *_: None)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    to_child = bytearray()   # stdin -> pty
    to_parent = bytearray()  # pty -> stdout
    control_buf = b""
    stdin_open = True
    master_open = True
    status = None            # wait status once the child is gone
    stopping = False         # we were told to end the session

    def reap():
        nonlocal status
        if status is None:
            try:
                done, st = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                done, st = pid, 0
            if done == pid:
                status = st
        return status is not None

    def flush_stdout(deadline):
        while to_parent and time.monotonic() < deadline:
            try:
                del to_parent[: os.write(1, to_parent)]
            except BlockingIOError:
                select.select([], [1], [], 0.05)
            except OSError:
                return

    def drain_master():
        """After the child has exited: pick up what it still wrote, without waiting on
        background jobs that keep the terminal open."""
        while master_open:
            if not select.select([master], [], [], 0.05)[0]:
                return
            try:
                data = os.read(master, CHUNK)
            except OSError:
                return
            if not data:
                return
            to_parent.extend(data)
            flush_stdout(time.monotonic() + 2)

    def kill_group(sig):
        try:
            os.killpg(pid, sig)
        except OSError:
            pass

    def terminate():
        """Ends the session: hang up, then kill what ignores it."""
        kill_group(signal.SIGHUP)
        kill_group(signal.SIGCONT)
        deadline = time.monotonic() + 1.5
        while not reap() and time.monotonic() < deadline:
            time.sleep(0.02)
        kill_group(signal.SIGKILL)
        if status is None:
            try:
                os.waitpid(pid, 0)
            except OSError:
                pass

    while True:
        if reap():
            break
        if stopping:
            terminate()
            sys.exit(129)

        readers = [wake_r]
        writers = []
        if master_open and len(to_parent) < OUT_HIGH_WATER:
            readers.append(master)
        if stdin_open and len(to_child) < HIGH_WATER:
            readers.append(0)
        if control is not None:
            readers.append(control)
        if to_child and master_open:
            writers.append(master)
        if to_parent:
            writers.append(1)
        try:
            readable, writable, _ = select.select(readers, writers, [], 1.0)
        except InterruptedError:
            continue

        if wake_r in readable:
            try:
                signals = os.read(wake_r, 256)
            except OSError:
                signals = b""
            if any(s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT) for s in signals):
                stopping = True
                continue

        if control in readable:
            try:
                data = os.read(control, 4096)
            except BlockingIOError:
                data = None
            except OSError:
                data = b""
            if data == b"":
                os.close(control)
                control = None
            elif data:
                *lines, control_buf = (control_buf + data).split(b"\n")
                control_buf = control_buf[-64:]
                # Only the newest size matters.
                for line in reversed(lines):
                    parts = line.split()
                    new_size = parse_size(parts[0], parts[1]) if len(parts) == 2 else None
                    if new_size:
                        if master_open:
                            set_size(master, new_size)
                        break

        if 0 in readable:
            try:
                data = os.read(0, CHUNK)
            except BlockingIOError:
                data = None
            except OSError:
                data = b""
            if data == b"":
                # The caller is gone: nobody is left to talk to the session.
                stdin_open = False
                stopping = True
                continue
            if data:
                to_child.extend(data)

        if master in readable:
            try:
                data = os.read(master, CHUNK)
            except BlockingIOError:
                data = None
            except OSError as e:
                # EIO: every process closed the terminal.
                data = b"" if e.errno == errno.EIO else None
                if data is None:
                    raise
            if data == b"":
                master_open = False
            elif data:
                to_parent.extend(data)
                while len(data) >= PTY_PIECE and len(to_parent) < OUT_HIGH_WATER:
                    if not select.select([master], [], [], MORE_WAIT)[0]:
                        break
                    try:
                        data = os.read(master, CHUNK)
                    except OSError:
                        break  # closed: the next round sees it
                    to_parent.extend(data)

        if master in writable and to_child:
            try:
                del to_child[: os.write(master, to_child)]
            except BlockingIOError:
                pass
            except OSError:
                to_child.clear()

        if 1 in writable and to_parent:
            try:
                del to_parent[: os.write(1, to_parent)]
            except BlockingIOError:
                pass
            except OSError:
                # Nobody reads our output any more.
                stopping = True

        if not master_open and not reap():
            # The terminal is closed but the command lingers; wait for it briefly, then end it.
            deadline = time.monotonic() + 1.0
            while not reap() and time.monotonic() < deadline:
                time.sleep(0.02)
            if status is None:
                stopping = True

    drain_master()
    flush_stdout(time.monotonic() + 2)
    # Background jobs of the session must not outlive it.
    kill_group(signal.SIGHUP)
    sys.exit(exit_code(status))


if __name__ == "__main__":
    main()
