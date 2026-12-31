/* Unreachable link-time trapping stubs for freestanding wasm32 --dev (no-LTO).
 *
 * In Blood v0.0.25, std.sys.write_at_non_append_fd (std/sys/fs/os.blood:1163)
 * lacks a `.Wasm` guard on its `Fs.native_fd` `Option.Some` branch, so without
 * LTO (`blood build --dev`, which also breaks upstream `bsqlite.cabi --dev`),
 * dead calls to `pwrite` (std.pwrite_fd_once) and `fcntl`
 * (std.os.BorrowedFd.pwrite) remain in the linked module. `OpfsFs.native_fd`
 * always returns `Option.None`, so both functions are unreachable at runtime.
 *
 * LTO builds (`--opt 1 --lto thin` and `--release --opt 2`) eliminate both
 * calls without these stubs and strip them via `--gc-sections`. Delete this
 * file once upstream Blood gates `write_at_non_append_fd` on `.Wasm`.
 */
#if defined(__wasm32__) && !defined(__wasi__)
__attribute__((visibility("hidden")))
long long pwrite(int fd, const void *buf, unsigned long count, long long offset) {
    (void)fd;
    (void)buf;
    (void)count;
    (void)offset;
    __builtin_trap();
}

__attribute__((visibility("hidden")))
int fcntl(int fd, int cmd, int arg) {
    (void)fd;
    (void)cmd;
    (void)arg;
    __builtin_trap();
}
#else
typedef int bd_catalog_wasm_stubs_unused;
#endif
