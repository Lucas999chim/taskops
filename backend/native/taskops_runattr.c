/*
 * Per-node run artifact write tracer.
 *
 * Loaded with LD_PRELOAD into operator subprocesses (and their descendants)
 * while the backend has an active artifact trace. It records the destination
 * path of every write-intent open, rename, link, and truncate into the trace
 * file named by TASKOPS_RUNATTR_TRACE. The worker filters those paths against
 * the run directory and attributes the files to the node that actually wrote
 * them, even when other nodes run in parallel in the same shared run folder.
 * Symlink creation is intentionally not logged: artifact listings skip
 * symlinks, and resolving one to its target would blame the link creator for
 * a file it never wrote.
 *
 * Logging uses raw syscalls so the tracer never recurses through libc.
 */
#define _GNU_SOURCE

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

static __thread int in_hook = 0;
static int trace_fd = -2;
static char trace_path[PATH_MAX];

static int ensure_trace_fd(void) {
    if (trace_fd != -2) {
        return trace_fd;
    }
    const char *path = getenv("TASKOPS_RUNATTR_TRACE");
    if (path == NULL || path[0] == '\0') {
        trace_fd = -1;
        return -1;
    }
    size_t length = strlen(path);
    if (length >= sizeof(trace_path)) {
        trace_fd = -1;
        return -1;
    }
    memcpy(trace_path, path, length + 1);
    long fd = syscall(
        SYS_openat,
        AT_FDCWD,
        trace_path,
        O_WRONLY | O_APPEND | O_CLOEXEC | O_NOFOLLOW,
        0
    );
    trace_fd = fd >= 0 ? (int)fd : -1;
    return trace_fd;
}

static void log_absolute(const char *path, int dirfd) {
    if (path == NULL || path[0] == '\0') {
        return;
    }
    char absolute[PATH_MAX];
    if (path[0] == '/') {
        int written = snprintf(absolute, sizeof(absolute), "%s", path);
        if (written <= 0 || (size_t)written >= sizeof(absolute)) {
            return;
        }
    } else {
        char base[PATH_MAX];
        if (dirfd == AT_FDCWD) {
            long got = syscall(SYS_getcwd, base, sizeof(base));
            if (got <= 0) {
                return;
            }
            base[sizeof(base) - 1] = '\0';
        } else {
            char link_path[64];
            int link_length = snprintf(
                link_path, sizeof(link_path), "/proc/self/fd/%d", dirfd
            );
            if (link_length <= 0 || (size_t)link_length >= sizeof(link_path)) {
                return;
            }
            long got = syscall(
                SYS_readlinkat, AT_FDCWD, link_path, base, sizeof(base) - 1
            );
            if (got <= 0 || (size_t)got >= sizeof(base)) {
                return;
            }
            base[got] = '\0';
        }
        int written = snprintf(
            absolute, sizeof(absolute), "%s/%s", base, path
        );
        if (written <= 0 || (size_t)written >= sizeof(absolute)) {
            return;
        }
    }
    size_t length = strlen(absolute);
    if (length + 1 >= sizeof(absolute)) {
        return;
    }
    absolute[length] = '\n';
    int fd = ensure_trace_fd();
    if (fd < 0) {
        return;
    }
    long ignored = syscall(SYS_write, fd, absolute, length + 1);
    (void)ignored;
}

static int flags_write(int flags) {
    int access = flags & O_ACCMODE;
    if (access == O_WRONLY || access == O_RDWR) {
        return 1;
    }
    return (flags & (O_CREAT | O_TRUNC | O_APPEND)) != 0;
}

static int mode_writes(const char *mode) {
    if (mode == NULL) {
        return 0;
    }
    return strchr(mode, 'w') != NULL || strchr(mode, 'a') != NULL ||
           strchr(mode, '+') != NULL;
}

#define RESOLVE(real_fn, symbol, fallback)                                  \
    do {                                                                    \
        if ((real_fn) == NULL) {                                            \
            if (in_hook) {                                                  \
                return fallback;                                            \
            }                                                               \
            in_hook = 1;                                                    \
            *(void **)(&(real_fn)) = dlsym(RTLD_NEXT, symbol);              \
            in_hook = 0;                                                    \
            if ((real_fn) == NULL) {                                        \
                return fallback;                                            \
            }                                                               \
        }                                                                   \
    } while (0)

int open(const char *path, int flags, ...) {
    mode_t mode = 0;
    if ((flags & O_CREAT) != 0 || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list args;
        va_start(args, flags);
        mode = (mode_t)va_arg(args, int);
        va_end(args);
    }
    static int (*real_fn)(const char *, int, ...) = NULL;
    RESOLVE(
        real_fn,
        "open",
        (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode)
    );
    if (in_hook) {
        return real_fn(path, flags, mode);
    }
    int fd = real_fn(path, flags, mode);
    int saved_errno = errno;
    if (fd >= 0 && flags_write(flags)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return fd;
}

int open64(const char *path, int flags, ...) {
    mode_t mode = 0;
    if ((flags & O_CREAT) != 0 || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list args;
        va_start(args, flags);
        mode = (mode_t)va_arg(args, int);
        va_end(args);
    }
    static int (*real_fn)(const char *, int, ...) = NULL;
    RESOLVE(
        real_fn,
        "open64",
        (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode)
    );
    if (in_hook) {
        return real_fn(path, flags, mode);
    }
    int fd = real_fn(path, flags, mode);
    int saved_errno = errno;
    if (fd >= 0 && flags_write(flags)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return fd;
}

int __open_2(const char *path, int flags) {
    return open(path, flags);
}

int __open64_2(const char *path, int flags) {
    return open64(path, flags);
}

int openat(int dirfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if ((flags & O_CREAT) != 0 || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list args;
        va_start(args, flags);
        mode = (mode_t)va_arg(args, int);
        va_end(args);
    }
    static int (*real_fn)(int, const char *, int, ...) = NULL;
    RESOLVE(
        real_fn,
        "openat",
        (int)syscall(SYS_openat, dirfd, path, flags, mode)
    );
    if (in_hook) {
        return real_fn(dirfd, path, flags, mode);
    }
    int fd = real_fn(dirfd, path, flags, mode);
    int saved_errno = errno;
    if (fd >= 0 && flags_write(flags)) {
        in_hook = 1;
        log_absolute(path, dirfd);
        in_hook = 0;
    }
    errno = saved_errno;
    return fd;
}

int openat64(int dirfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if ((flags & O_CREAT) != 0 || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list args;
        va_start(args, flags);
        mode = (mode_t)va_arg(args, int);
        va_end(args);
    }
    static int (*real_fn)(int, const char *, int, ...) = NULL;
    RESOLVE(
        real_fn,
        "openat64",
        (int)syscall(SYS_openat, dirfd, path, flags, mode)
    );
    if (in_hook) {
        return real_fn(dirfd, path, flags, mode);
    }
    int fd = real_fn(dirfd, path, flags, mode);
    int saved_errno = errno;
    if (fd >= 0 && flags_write(flags)) {
        in_hook = 1;
        log_absolute(path, dirfd);
        in_hook = 0;
    }
    errno = saved_errno;
    return fd;
}

int __openat_2(int dirfd, const char *path, int flags) {
    return openat(dirfd, path, flags);
}

int __openat64_2(int dirfd, const char *path, int flags) {
    return openat64(dirfd, path, flags);
}

int creat(const char *path, mode_t mode) {
    return open(path, O_CREAT | O_WRONLY | O_TRUNC, mode);
}

int creat64(const char *path, mode_t mode) {
    return open64(path, O_CREAT | O_WRONLY | O_TRUNC, mode);
}

FILE *fopen(const char *path, const char *mode) {
    static FILE *(*real_fn)(const char *, const char *) = NULL;
    RESOLVE(real_fn, "fopen", NULL);
    if (in_hook) {
        return real_fn(path, mode);
    }
    FILE *handle = real_fn(path, mode);
    int saved_errno = errno;
    if (handle != NULL && mode_writes(mode)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return handle;
}

FILE *fopen64(const char *path, const char *mode) {
    static FILE *(*real_fn)(const char *, const char *) = NULL;
    RESOLVE(real_fn, "fopen64", NULL);
    if (in_hook) {
        return real_fn(path, mode);
    }
    FILE *handle = real_fn(path, mode);
    int saved_errno = errno;
    if (handle != NULL && mode_writes(mode)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return handle;
}

FILE *freopen(const char *path, const char *mode, FILE *stream) {
    static FILE *(*real_fn)(const char *, const char *, FILE *) = NULL;
    RESOLVE(real_fn, "freopen", NULL);
    if (in_hook) {
        return real_fn(path, mode, stream);
    }
    FILE *handle = real_fn(path, mode, stream);
    int saved_errno = errno;
    if (handle != NULL && path != NULL && mode_writes(mode)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return handle;
}

FILE *freopen64(const char *path, const char *mode, FILE *stream) {
    static FILE *(*real_fn)(const char *, const char *, FILE *) = NULL;
    RESOLVE(real_fn, "freopen64", NULL);
    if (in_hook) {
        return real_fn(path, mode, stream);
    }
    FILE *handle = real_fn(path, mode, stream);
    int saved_errno = errno;
    if (handle != NULL && path != NULL && mode_writes(mode)) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return handle;
}

int rename(const char *old_path, const char *new_path) {
    static int (*real_fn)(const char *, const char *) = NULL;
    RESOLVE(real_fn, "rename", -1);
    if (in_hook) {
        return real_fn(old_path, new_path);
    }
    int result = real_fn(old_path, new_path);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(new_path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int renameat(int old_dirfd, const char *old_path, int new_dirfd, const char *new_path) {
    static int (*real_fn)(int, const char *, int, const char *) = NULL;
    RESOLVE(real_fn, "renameat", -1);
    if (in_hook) {
        return real_fn(old_dirfd, old_path, new_dirfd, new_path);
    }
    int result = real_fn(old_dirfd, old_path, new_dirfd, new_path);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(new_path, new_dirfd);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int renameat2(
    int old_dirfd,
    const char *old_path,
    int new_dirfd,
    const char *new_path,
    unsigned int flags
) {
    static int (*real_fn)(int, const char *, int, const char *, unsigned int) = NULL;
    RESOLVE(real_fn, "renameat2", -1);
    if (in_hook) {
        return real_fn(old_dirfd, old_path, new_dirfd, new_path, flags);
    }
    int result = real_fn(old_dirfd, old_path, new_dirfd, new_path, flags);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(new_path, new_dirfd);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int link(const char *old_path, const char *new_path) {
    static int (*real_fn)(const char *, const char *) = NULL;
    RESOLVE(real_fn, "link", -1);
    if (in_hook) {
        return real_fn(old_path, new_path);
    }
    int result = real_fn(old_path, new_path);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(new_path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int linkat(
    int old_dirfd,
    const char *old_path,
    int new_dirfd,
    const char *new_path,
    int flags
) {
    static int (*real_fn)(int, const char *, int, const char *, int) = NULL;
    RESOLVE(real_fn, "linkat", -1);
    if (in_hook) {
        return real_fn(old_dirfd, old_path, new_dirfd, new_path, flags);
    }
    int result = real_fn(old_dirfd, old_path, new_dirfd, new_path, flags);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(new_path, new_dirfd);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int truncate(const char *path, off_t length) {
    static int (*real_fn)(const char *, off_t) = NULL;
    RESOLVE(real_fn, "truncate", -1);
    if (in_hook) {
        return real_fn(path, length);
    }
    int result = real_fn(path, length);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}

int truncate64(const char *path, off64_t length) {
    static int (*real_fn)(const char *, off64_t) = NULL;
    RESOLVE(real_fn, "truncate64", -1);
    if (in_hook) {
        return real_fn(path, length);
    }
    int result = real_fn(path, length);
    int saved_errno = errno;
    if (result == 0) {
        in_hook = 1;
        log_absolute(path, AT_FDCWD);
        in_hook = 0;
    }
    errno = saved_errno;
    return result;
}
