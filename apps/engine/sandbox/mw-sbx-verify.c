#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#define VERIFY_MAX_BINDS 64
#define VERIFY_DETAIL_MAX 4352

struct verify_expect {
    int read_only;
    unsigned long long dev;
    unsigned long long ino;
    const char *dest;
};

struct verify_args {
    size_t count;
    struct verify_expect binds[VERIFY_MAX_BINDS];
    char **command;
};

static __attribute__((noreturn)) void verify_refuse(const char *detail) {
    fprintf(stderr, "mw-sbx: refused: verify: %s\n", detail);
    exit(125);
}

static int verify_parse_decimal(const char *text, size_t len, unsigned long long max, unsigned long long *out) {
    if (len == 0) return 0;
    unsigned long long value = 0;
    for (size_t i = 0; i < len; i++) {
        if (text[i] < '0' || text[i] > '9') return 0;
        unsigned long long digit = (unsigned long long)(text[i] - '0');
        if (value > (max - digit) / 10) return 0;
        value = value * 10 + digit;
    }
    *out = value;
    return 1;
}

static int verify_parse_id(const char *text, struct verify_expect *bind) {
    const char *colon = strchr(text, ':');
    if (!colon) return 0;
    return verify_parse_decimal(text, (size_t)(colon - text), UINT64_MAX, &bind->dev)
        && verify_parse_decimal(colon + 1, strlen(colon + 1), UINT64_MAX, &bind->ino);
}

static const char *verify_parse_args(int argc, char **argv, struct verify_args *out) {
    if (argc < 2 || !argv[1]) return "missing bind count";
    unsigned long long count;
    if (!verify_parse_decimal(argv[1], strlen(argv[1]), VERIFY_MAX_BINDS, &count)) return "bind count is not a decimal from 0 to 64";
    size_t needed = 2 + (size_t)count * 3;
    if ((size_t)argc < needed) return "fewer bind triples than the count";
    for (size_t i = 0; i < count; i++) {
        char **triple = argv + 2 + i * 3;
        struct verify_expect *bind = &out->binds[i];
        if (strcmp(triple[0], "ro") == 0) bind->read_only = 1;
        else if (strcmp(triple[0], "rw") == 0) bind->read_only = 0;
        else return "bind flag is not ro or rw";
        if (!verify_parse_id(triple[1], bind)) return "bind id is not <dev>:<ino> in decimal";
        if (triple[2][0] != '/') return "bind dest is not absolute";
        bind->dest = triple[2];
    }
    if ((size_t)argc == needed || strcmp(argv[needed], "--") != 0) return "bind triples are not followed by --";
    if ((size_t)argc == needed + 1) return "no command after --";
    out->count = (size_t)count;
    out->command = argv + needed + 1;
    return NULL;
}

static int verify_ids_match(const struct statx *stx, const struct verify_expect *bind) {
    return (unsigned long long)makedev(stx->stx_dev_major, stx->stx_dev_minor) == bind->dev && stx->stx_ino == bind->ino;
}

static const char *verify_bind_at(const struct verify_expect *bind, int fd) {
    unsigned int mask = STATX_TYPE | STATX_INO;
    struct statx by_path;
    struct statx by_fd;
    if (statx(AT_FDCWD, bind->dest, AT_SYMLINK_NOFOLLOW, mask, &by_path) != 0) return "dest does not stat";
    if (statx(fd, "", AT_EMPTY_PATH, mask, &by_fd) != 0) return "dest fd does not stat";
    if ((by_path.stx_mask & mask) != mask || (by_fd.stx_mask & mask) != mask) return "kernel does not report type and inode";
    if (S_ISLNK(by_path.stx_mode) || S_ISLNK(by_fd.stx_mode)) return "dest is a symlink";
    if (!verify_ids_match(&by_path, bind) || !verify_ids_match(&by_fd, bind)) return "dest dev:ino does not match the pinned source";
    if (!(by_fd.stx_attributes_mask & STATX_ATTR_MOUNT_ROOT)) return "kernel does not report mount roots";
    if (!(by_fd.stx_attributes & STATX_ATTR_MOUNT_ROOT)) return "dest is not a mount root";
    if (bind->read_only) {
        struct statvfs vfs;
        if (fstatvfs(fd, &vfs) != 0) return "dest does not statvfs";
        if (!(vfs.f_flag & ST_RDONLY)) return "ro bind is not read-only";
    }
    return NULL;
}

static const char *verify_bind(const struct verify_expect *bind) {
    struct open_how how;
    memset(&how, 0, sizeof how);
    how.flags = O_PATH | O_NOFOLLOW | O_CLOEXEC;
    how.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
    int fd = (int)syscall(SYS_openat2, AT_FDCWD, bind->dest, &how, sizeof how);
    if (fd < 0) {
        if (errno == ENOSYS) return "openat2 is not available";
        if (errno == ELOOP) return "dest has a symlink component";
        return "dest does not resolve";
    }
    const char *failure = verify_bind_at(bind, fd);
    close(fd);
    return failure;
}

int main(int argc, char **argv) {
    static struct verify_args args;
    const char *failure = verify_parse_args(argc, argv, &args);
    if (failure) verify_refuse(failure);
    for (size_t i = 0; i < args.count; i++) {
        failure = verify_bind(&args.binds[i]);
        if (failure) {
            char detail[VERIFY_DETAIL_MAX];
            snprintf(detail, sizeof detail, "%s: %s", failure, args.binds[i].dest);
            verify_refuse(detail);
        }
    }
    execvp(args.command[0], args.command);
    const char *name = strerrorname_np(errno);
    fprintf(stderr, "mw-sbx-verify: exec failed: %s\n", name ? name : "unknown errno");
    return 127;
}
