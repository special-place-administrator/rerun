#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define SBX_UID 10002
#define SBX_GID 10002
#define BWRAP "/usr/bin/bwrap"
#define PROBE "/usr/local/libexec/mw-sbx-probe"
#define VERIFY "/usr/local/libexec/mw-sbx-verify"
#define DATA_ROOT "/data"
#define WT_ROOT "/data/work/wt/"
#define REPOS_ROOT "/data/work/repos/"
#define SBX_HOME_ROOT "/data/sbx-home/"
#define EGRESS_ROOT "/run/mw-sbx/"
#define MAX_BINDS 64
#define MAX_LINE 4096
#define FIRST_BIND_FD 3

#ifndef MW_SBX_OPENAT2
#define MW_SBX_OPENAT2(path, how) syscall(SYS_openat2, AT_FDCWD, (path), (how), sizeof *(how))
#endif

extern char **environ;

static const char *const FIXED_ARGS[] = {
    "bwrap",
    "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
    "--disable-userns", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/etc", "/etc",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
};
#define FIXED_COUNT (sizeof FIXED_ARGS / sizeof FIXED_ARGS[0])

static const char *const FORBIDDEN_TREES[] = { "/proc", "/sys", "/dev", "/run", "/root", "/boot", "/tmp", "/home" };
static const char *const RO_ONLY[] = { "/app", "/data/tools", "/data/mcp-packages", "/usr/local", "/etc" };
static const char *const DATA_ALLOWED[] = { "/data/mcp-packages", "/data/shared", "/data/tools/bin", "/data/tools/everos-mcp", "/data/tools/uv-python" };
static const char *const DATA_SEGMENT_ROOTS[] = { "/data/mcp-cwd/", WT_ROOT, REPOS_ROOT, SBX_HOME_ROOT };
static const char *const ENV_DROPPED_PREFIXES[] = { "LD_", "MALLOC_" };
static const char *const ENV_DROPPED_NAMES[] = { "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH", "HOSTALIASES", "RES_OPTIONS", "LOCALDOMAIN", "NLSPATH", "TMPDIR", "GETCONF_DIR", "NIS_PATH", "RESOLV_HOST_CONF", "TZDIR" };
static char SBX_TMPDIR_ENTRY[] = "TMPDIR=/tmp";
static const char *const NAMESPACES[] = { "user", "mnt", "pid", "net", "ipc", "uts" };
#define NS_COUNT (sizeof NAMESPACES / sizeof NAMESPACES[0])

enum pin_kind { PIN_EGRESS, PIN_TREE, PIN_CWD };

struct bind {
    int writable;
    char *path;
    int fd;
    dev_t dev;
    ino_t ino;
};

static __attribute__((noreturn)) void refuse(const char *step, const char *detail) {
    fprintf(stderr, "mw-sbx: refused: %s: %s\n", step, detail);
    exit(125);
}

static __attribute__((noreturn)) void refuse_errno(const char *step) {
    int err = errno;
    const char *name = strerrorname_np(err);
    char detail[256];
    snprintf(detail, sizeof detail, "%s (%s)", name ? name : "unknown errno", strerror(err));
    refuse(step, detail);
}

static __attribute__((noreturn)) void refuse_path(const char *reason, const char *path) {
    char detail[MAX_LINE + 128];
    snprintf(detail, sizeof detail, "%s: %s", reason, path);
    refuse("spec", detail);
}

static int is_under(const char *path, const char *prefix) {
    size_t len = strlen(prefix);
    return strncmp(path, prefix, len) == 0 && (path[len] == '\0' || path[len] == '/');
}

static const char *after_segment(const char *path, const char *prefix) {
    size_t len = strlen(prefix);
    if (strncmp(path, prefix, len) != 0) return NULL;
    const char *segment = path + len;
    const char *end = strchr(segment, '/');
    if (!end) end = segment + strlen(segment);
    if (end == segment) return NULL;
    return end;
}

static int data_path_allowed(const char *path) {
    for (size_t i = 0; i < sizeof DATA_ALLOWED / sizeof DATA_ALLOWED[0]; i++) {
        if (is_under(path, DATA_ALLOWED[i])) return 1;
    }
    for (size_t i = 0; i < sizeof DATA_SEGMENT_ROOTS / sizeof DATA_SEGMENT_ROOTS[0]; i++) {
        const char *rest = after_segment(path, DATA_SEGMENT_ROOTS[i]);
        if (rest && (*rest == '\0' || *rest == '/')) return 1;
    }
    const char *rest = after_segment(path, "/data/agents/");
    if (rest && is_under(rest, "/workspace")) return 1;
    return 0;
}

static enum pin_kind check_path(const char *path, int writable) {
    if (path[0] != '/') refuse_path("path is not absolute", path);
    if (strcmp(path, "/") == 0) refuse_path("path is the root", path);
    const char *egress_end = after_segment(path, EGRESS_ROOT);
    if (egress_end && *egress_end == '\0') {
        if (writable) refuse_path("path is read-only only", path);
        return PIN_EGRESS;
    }
    for (size_t i = 0; i < sizeof FORBIDDEN_TREES / sizeof FORBIDDEN_TREES[0]; i++) {
        if (is_under(path, FORBIDDEN_TREES[i])) refuse_path("path is in a system tree", path);
    }
    for (size_t i = 0; writable && i < sizeof RO_ONLY / sizeof RO_ONLY[0]; i++) {
        if (is_under(path, RO_ONLY[i])) refuse_path("path is read-only only", path);
    }
    if (is_under(path, DATA_ROOT) && !data_path_allowed(path)) refuse_path("path is not allowed under /data", path);
    return PIN_TREE;
}

static __attribute__((noreturn)) void refuse_path_errno(const char *reason, const char *path, int err) {
    const char *name = strerrorname_np(err);
    char detail[MAX_LINE + 64];
    snprintf(detail, sizeof detail, "%s (%s): %s", reason, name ? name : "unknown errno", path);
    refuse("spec", detail);
}

static int type_matches(mode_t mode, enum pin_kind kind) {
    if (kind == PIN_TREE) return S_ISDIR(mode) || S_ISREG(mode);
    return S_ISDIR(mode);
}

static int pin_source(const char *path, enum pin_kind kind, struct stat *st) {
    if (path[0] != '/') refuse_path("path is not absolute", path);
    struct open_how how;
    memset(&how, 0, sizeof how);
    how.flags = O_PATH | O_NOFOLLOW;
    how.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
    int fd = (int)MW_SBX_OPENAT2(path, &how);
    if (fd < 0) {
        int err = errno;
        if (err == ENOSYS) refuse_path("openat2 is not available", path);
        if (err == ELOOP) refuse_path("path has a symlink component", path);
        refuse_path_errno("path does not resolve", path, err);
    }
    char link[32];
    char target[PATH_MAX + 1];
    snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
    ssize_t len = readlink(link, target, sizeof target);
    if (len < 0) refuse_path_errno("path fd does not read back", path, errno);
    if ((size_t)len >= sizeof target) refuse_path("path is not canonical", path);
    target[len] = '\0';
    if (strcmp(target, path) != 0) refuse_path("path is not canonical", path);
    if (fstat(fd, st) != 0) refuse_path_errno("path fd does not stat", path, errno);
    if (!type_matches(st->st_mode, kind)) refuse_path("path type does not match the bind kind", path);
    return fd;
}

static size_t parse_spec(char *spec, struct bind *binds, const char **cwd) {
    size_t count = 0;
    int has_cwd = 0;
    char *line = spec;
    while (line && *line != '\0') {
        char *next = strchr(line, '\n');
        if (next) *next++ = '\0';
        size_t len = strlen(line);
        if (len >= MAX_LINE) refuse("spec", "line too long");
        if (len > 0) {
            if (strncmp(line, "ro ", 3) == 0 || strncmp(line, "rw ", 3) == 0) {
                if (count == MAX_BINDS) refuse("spec", "too many bind lines");
                enum pin_kind kind = check_path(line + 3, line[1] == 'w');
                struct stat st;
                binds[count].fd = pin_source(line + 3, kind, &st);
                binds[count].writable = line[1] == 'w';
                binds[count].path = line + 3;
                binds[count].dev = st.st_dev;
                binds[count].ino = st.st_ino;
                count++;
            } else if (strncmp(line, "cwd ", 4) == 0) {
                if (has_cwd) refuse("spec", "more than one cwd line");
                if (strcmp(line + 4, "/tmp") != 0) {
                    check_path(line + 4, 0);
                    struct stat st;
                    close(pin_source(line + 4, PIN_CWD, &st));
                }
                *cwd = line + 4;
                has_cwd = 1;
            } else {
                refuse("spec", "line is not ro, rw or cwd followed by one path");
            }
        }
        line = next;
    }
    for (size_t i = 0; i < count; i++) {
        for (size_t j = i + 1; j < count; j++) {
            if (is_under(binds[i].path, binds[j].path)) refuse_path("bind is shadowed by a later bind", binds[i].path);
        }
    }
    if (strcmp(*cwd, "/tmp") != 0) {
        int bound = 0;
        for (size_t i = 0; i < count && !bound; i++) bound = is_under(*cwd, binds[i].path);
        if (!bound) refuse_path("cwd is not under a bound path", *cwd);
    }
    return count;
}

static int env_entry_dropped(const char *entry) {
    const char *eq = strchr(entry, '=');
    if (!eq) return 1;
    size_t name_len = (size_t)(eq - entry);
    for (size_t i = 0; i < sizeof ENV_DROPPED_PREFIXES / sizeof ENV_DROPPED_PREFIXES[0]; i++) {
        size_t len = strlen(ENV_DROPPED_PREFIXES[i]);
        if (name_len >= len && memcmp(entry, ENV_DROPPED_PREFIXES[i], len) == 0) return 1;
    }
    for (size_t i = 0; i < sizeof ENV_DROPPED_NAMES / sizeof ENV_DROPPED_NAMES[0]; i++) {
        if (name_len == strlen(ENV_DROPPED_NAMES[i]) && memcmp(entry, ENV_DROPPED_NAMES[i], name_len) == 0) return 1;
    }
    return 0;
}

static char **scrubbed_environ(char *const *env) {
    size_t count = 0;
    while (env && env[count]) count++;
    char **scrubbed = calloc(count + 2, sizeof *scrubbed);
    if (!scrubbed) refuse_errno("env");
    size_t n = 0;
    for (size_t i = 0; i < count; i++) {
        if (!env_entry_dropped(env[i])) scrubbed[n++] = env[i];
    }
    scrubbed[n] = SBX_TMPDIR_ENTRY;
    return scrubbed;
}

static int caps_are_empty(void) {
    struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
    struct __user_cap_data_struct data[2];
    memset(data, 0xff, sizeof data);
    if (syscall(SYS_capget, &header, data) != 0) return 0;
    for (int i = 0; i < 2; i++) {
        if (data[i].effective || data[i].permitted || data[i].inheritable) return 0;
    }
    return 1;
}

static void drop_privileges(void) {
    gid_t group = SBX_GID;
    if (setgroups(1, &group) != 0) refuse_errno("setgroups");
    if (setresgid(SBX_GID, SBX_GID, SBX_GID) != 0) refuse_errno("setresgid");
    if (setresuid(SBX_UID, SBX_UID, SBX_UID) != 0) refuse_errno("setresuid");
    struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
    struct __user_cap_data_struct data[2];
    memset(data, 0, sizeof data);
    if (syscall(SYS_capset, &header, data) != 0) refuse_errno("capset");
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) refuse_errno("no_new_privs");
}

static void check_verifier(void) {
    int fd = open(VERIFY, O_PATH | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) refuse_errno("verify");
    struct stat st;
    if (fstat(fd, &st) != 0) refuse_errno("verify");
    close(fd);
    if (!S_ISREG(st.st_mode)) refuse("verify", "the verifier is not a regular file");
    if (st.st_uid != 0 || st.st_gid != 0) refuse("verify", "the verifier is not owned by root:root");
    if (st.st_mode & (S_IWGRP | S_IWOTH)) refuse("verify", "the verifier is writable by group or others");
}

static void assert_dropped(const struct bind *binds, size_t bind_count) {
    uid_t ruid, euid, suid;
    gid_t rgid, egid, sgid;
    if (getresuid(&ruid, &euid, &suid) != 0) refuse("assert", "getresuid failed");
    if (ruid != SBX_UID || euid != SBX_UID || suid != SBX_UID) refuse("assert", "uids are not the sandbox uid");
    if (getresgid(&rgid, &egid, &sgid) != 0) refuse("assert", "getresgid failed");
    if (rgid != SBX_GID || egid != SBX_GID || sgid != SBX_GID) refuse("assert", "gids are not the sandbox gid");
    gid_t groups[2];
    if (getgroups(0, NULL) != 1 || getgroups(1, groups) != 1 || groups[0] != SBX_GID) refuse("assert", "supplementary groups are not exactly the sandbox gid");
    if (!caps_are_empty()) refuse("assert", "capabilities are not empty");
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) refuse("assert", "no_new_privs is not set");
    for (size_t i = 0; i < bind_count; i++) {
        int fd = FIRST_BIND_FD + (int)i;
        int flags = fcntl(fd, F_GETFD);
        if (binds[i].fd != fd || flags < 0 || (flags & FD_CLOEXEC)) refuse("assert", "bind fds are not exactly the inheritable fds after 2");
    }
    int after = FIRST_BIND_FD + (int)bind_count;
    errno = 0;
    if (fcntl(after, F_GETFD) != -1 || errno != EBADF) refuse("assert", "an fd after the bind fds is open");
}

int main(int argc, char **argv) {
    if (close_range(3, ~0U, 0) != 0) refuse_errno("close_range");
    umask(0002);

    int selftest = argc == 2 && strcmp(argv[1], "--selftest") == 0;
    int run = argc >= 3 && strcmp(argv[1], "--") == 0;
    if (!selftest && !run) refuse("usage", "mw-sbx --selftest | mw-sbx -- <cmd> [args...]");

    const char *raw_spec = getenv("MW_SBX_SPEC");
    char *spec = strdup(raw_spec ? raw_spec : "");
    if (!spec) refuse_errno("spec_copy");
    if (unsetenv("MW_SBX_SPEC") != 0) refuse_errno("spec_unset");

    struct bind binds[MAX_BINDS];
    size_t bind_count = 0;
    const char *cwd = "/tmp";
    if (run) bind_count = parse_spec(spec, binds, &cwd);

    char ns_args[NS_COUNT][64];
    if (selftest) {
        for (size_t i = 0; i < NS_COUNT; i++) {
            char path[64];
            struct stat st;
            snprintf(path, sizeof path, "/proc/self/ns/%s", NAMESPACES[i]);
            if (stat(path, &st) != 0) refuse_errno("namespace_inode");
            snprintf(ns_args[i], sizeof ns_args[i], "%s=%llu", NAMESPACES[i], (unsigned long long)st.st_ino);
        }
    }

    drop_privileges();
    check_verifier();
    assert_dropped(binds, bind_count);

    char fd_args[MAX_BINDS][16];
    char id_args[MAX_BINDS][48];
    char count_arg[24];
    snprintf(count_arg, sizeof count_arg, "%zu", bind_count);
    size_t capacity = FIXED_COUNT + bind_count * 6 + 9 + NS_COUNT + (size_t)argc;
    const char **args = calloc(capacity, sizeof *args);
    if (!args) refuse_errno("argv");
    size_t n = 0;
    for (size_t i = 0; i < FIXED_COUNT; i++) args[n++] = FIXED_ARGS[i];
    for (size_t i = 0; i < bind_count; i++) {
        snprintf(fd_args[i], sizeof fd_args[i], "%d", binds[i].fd);
        snprintf(id_args[i], sizeof id_args[i], "%llu:%llu", (unsigned long long)binds[i].dev, (unsigned long long)binds[i].ino);
        args[n++] = binds[i].writable ? "--bind-fd" : "--ro-bind-fd";
        args[n++] = fd_args[i];
        args[n++] = binds[i].path;
    }
    args[n++] = "--chdir";
    args[n++] = cwd;
    args[n++] = "--";
    args[n++] = VERIFY;
    args[n++] = count_arg;
    for (size_t i = 0; i < bind_count; i++) {
        args[n++] = binds[i].writable ? "rw" : "ro";
        args[n++] = id_args[i];
        args[n++] = binds[i].path;
    }
    args[n++] = "--";
    if (run) {
        for (int i = 2; i < argc; i++) args[n++] = argv[i];
    } else {
        args[n++] = PROBE;
        args[n++] = "--inner";
        for (size_t i = 0; i < NS_COUNT; i++) args[n++] = ns_args[i];
    }
    args[n] = NULL;

    execve(BWRAP, (char *const *)args, scrubbed_environ(environ));
    refuse_errno("exec_bwrap");
}
