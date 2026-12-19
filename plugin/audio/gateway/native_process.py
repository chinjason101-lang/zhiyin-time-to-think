"""Own the serial native runtime and kill it with the Gateway worker."""

import ctypes as ct
from ctypes import wintypes as win
import struct
import subprocess


class BasicLimits(ct.Structure):
    _fields_ = [("per_process_time", ct.c_int64), ("per_job_time", ct.c_int64), ("flags", win.DWORD),
                ("min_ws", ct.c_size_t), ("max_ws", ct.c_size_t), ("active_limit", win.DWORD),
                ("affinity", ct.c_size_t), ("priority", win.DWORD), ("scheduling", win.DWORD)]


class ExtendedLimits(ct.Structure):
    _fields_ = [("basic", BasicLimits), ("io_counters", ct.c_uint64 * 6),
                ("process_limit", ct.c_size_t), ("job_limit", ct.c_size_t),
                ("process_peak", ct.c_size_t), ("job_peak", ct.c_size_t)]


kernel = ct.WinDLL("kernel32", use_last_error=True)
kernel.CreateJobObjectW.argtypes = (ct.c_void_p, win.LPCWSTR)
kernel.CreateJobObjectW.restype = win.HANDLE
kernel.SetInformationJobObject.argtypes = (win.HANDLE, ct.c_int, ct.c_void_p, win.DWORD)
kernel.AssignProcessToJobObject.argtypes = (win.HANDLE, win.HANDLE)
kernel.CloseHandle.argtypes = (win.HANDLE,)


class NativeExited(BaseException):
    """A broken native transport requires a fresh worker generation."""


class NativeProcess:
    def __init__(self, exe, model, evidence):
        self.evidence = evidence
        self.child = None
        self.job = kernel.CreateJobObjectW(None, None)
        if not self.job:
            raise ct.WinError(ct.get_last_error())
        try:
            limits = ExtendedLimits()
            limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not kernel.SetInformationJobObject(self.job, 9, ct.byref(limits), ct.sizeof(limits)):
                raise ct.WinError(ct.get_last_error())
            # Windows supplies the working directory as UTF-16. Only the fixed
            # ASCII model filename crosses the native argv boundary.
            self.child = subprocess.Popen([exe, model.name], cwd=model.parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
            if not kernel.AssignProcessToJobObject(self.job, int(self.child._handle)):
                raise ct.WinError(ct.get_last_error())
            self.child.stdin.write(b"G")
            self.child.stdin.flush()
            extent, self.loading = struct.unpack("<Id", self.receive(12))
            if extent != ct.sizeof(evidence):
                raise RuntimeError("Native worker evidence ABI differs")
        except BaseException:
            self.close(graceful=False)
            raise

    def receive(self, size):
        data = self.child.stdout.read(size)
        if len(data) != size:
            raise NativeExited(f"CrispASR native process disconnected (pid {self.child.pid}, exit {self.child.poll()})")
        return data

    def decode(self, pcm):
        try:
            self.child.stdin.write(struct.pack("<i", len(pcm)))
            self.child.stdin.write(memoryview(pcm).cast("B"))
            self.child.stdin.flush()
        except BrokenPipeError as error:
            raise NativeExited(f"CrispASR native request pipe closed (pid {self.child.pid})") from error
        code, = struct.unpack("<i", self.receive(4))
        return code, self.evidence.from_buffer_copy(self.receive(ct.sizeof(self.evidence)))

    def close(self, graceful=True):
        if not self.job:
            return
        try:
            if graceful and self.child and self.child.poll() is None:
                try:
                    self.child.stdin.write(struct.pack("<i", 0))
                    self.child.stdin.flush()
                    self.child.wait(timeout=10)
                except (OSError, subprocess.TimeoutExpired):
                    self.child.kill()
        finally:
            kernel.CloseHandle(self.job)
            self.job = None
            if self.child:
                if self.child.poll() is None:
                    self.child.kill()
                self.child.wait()
                self.child.stdin.close()
                self.child.stdout.close()
