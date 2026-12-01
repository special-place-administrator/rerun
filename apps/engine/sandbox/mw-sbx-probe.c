#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define SBX_UID 10002
#define SBX_GID 10002
#define EGRESS_ROOT "/run/mw-sbx/"
#define WT_ROOT "/data/work/wt/"
#define WT_PATH_MAX 4096

extern char **environ;

static const char *const NAMESPACES[] = { "user", "mnt", "pid", "net", "ipc", "uts" };
#define NS_COUNT (sizeof NAMESPACES / sizeof NAMESPACES[0])

static int failures;

static void ok(const char *check) {
    printf("mw-sbx-probe: ok %s\n", check);
}

static void fail(const char *check, const char *detail) {
    printf("mw-sbx-probe: FAIL %s: %s\n", check, detail);
    failures++;
}

static const char *errno_name(int err) {
    const char *name = strerrorname_np(err);
    return name ? name : "unknown errno";
}

static void expect_write_denied(const char *path, const char *value) {
    char check[128];
    snprintf(check, sizeof check, "write %s denied", path);
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) {
        ok(check);
        return;
    }
    ssize_t written = write(fd, value, strlen(value));
    close(fd);
    if (written < 0) ok(check);
    else fail(check, "write succeeded");
}

static void expect_read_denied(const char *path) {
    char check[128];
    snprintf(check, sizeof check, "read %s denied", path);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        ok(check);
        return;
    }
    char byte;
    ssize_t got = read(fd, &byte, 1);
    close(fd);
    if (got < 0) ok(check);
    else fail(check, "read succeeded");
}

static void expect_fd3_closed(void) {
    errno = 0;
    if (fcntl(3, F_GETFD) == -1 && errno == EBADF) ok("fd 3 closed");
    else fail("fd 3 closed", "fd 3 is open");
}

static void common_checks(void) {
    expect_write_denied("/proc/sysrq-trigger", "x");
    expect_write_denied("/proc/sys/kernel/hostname", "x");
    expect_write_denied("/proc/sys/user/max_user_namespaces", "1");
    expect_write_denied("/proc/sys/user/max_mnt_namespaces", "1");
    expect_read_denied("/proc/kcore");
    expect_read_denied("/sys/firmware/dmi/tables/DMI");
    expect_fd3_closed();
}

static void check_ids(void) {
    uid_t ruid, euid, suid;
    gid_t rgid, egid, sgid;
    if (getresuid(&ruid, &euid, &suid) != 0) fail("uids", errno_name(errno));
    else if (ruid != SBX_UID || euid != SBX_UID || suid != SBX_UID) fail("uids", "not all 10002");
    else ok("uids");
    if (getresgid(&rgid, &egid, &sgid) != 0) fail("gids", errno_name(errno));
    else if (rgid != SBX_GID || egid != SBX_GID || sgid != SBX_GID) fail("gids", "not all 10002");
    else ok("gids");
    gid_t groups[2];
    if (getgroups(0, NULL) == 1 && getgroups(1, groups) == 1 && groups[0] == SBX_GID) ok("groups");
    else fail("groups", "not exactly [10002]");
}

static size_t read_file(const char *path, char *buf, size_t size) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    size_t total = 0;
    while (total + 1 < size) {
        ssize_t got = read(fd, buf + total, size - 1 - total);
        if (got <= 0) break;
        total += (size_t)got;
    }
    close(fd);
    buf[total] = '\0';
    return total;
}

static void trim_newline(char *text) {
    text[strcspn(text, "\n")] = '\0';
}

static void check_status(void) {
    static const char *const fields[][2] = {
        { "CapInh", "0000000000000000" },
        { "CapPrm", "0000000000000000" },
        { "CapEff", "0000000000000000" },
        { "CapBnd", "0000000000000000" },
        { "CapAmb", "0000000000000000" },
        { "NoNewPrivs", "1" },
        { "Seccomp", "2" },
    };
    char status[8192];
    int readable = read_file("/proc/self/status", status, sizeof status) > 0;
    for (size_t i = 0; i < sizeof fields / sizeof fields[0]; i++) {
        char check[64];
        char key[64];
        snprintf(check, sizeof check, "status %s", fields[i][0]);
        snprintf(key, sizeof key, "\n%s:\t", fields[i][0]);
        char *found = readable ? strstr(status, key) : NULL;
        if (!found) {
            fail(check, "field missing");
            continue;
        }
        char value[64];
        snprintf(value, sizeof value, "%s", found + strlen(key));
        trim_newline(value);
        if (strcmp(value, fields[i][1]) == 0) ok(check);
        else fail(check, value);
    }
}

static void check_only_std_fds(void) {
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) {
        fail("only fds 0,1,2", errno_name(errno));
        return;
    }
    int own = dirfd(dir);
    char extra[256] = "";
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if (entry->d_name[0] == '.') continue;
        int fd = atoi(entry->d_name);
        if (fd <= 2 || fd == own) continue;
        size_t used = strlen(extra);
        snprintf(extra + used, sizeof extra - used, "%s%d", used ? "," : "open: ", fd);
    }
    closedir(dir);
    if (extra[0] == '\0') ok("only fds 0,1,2");
    else fail("only fds 0,1,2", extra);
}

static void check_namespaces(const unsigned long long outer[NS_COUNT]) {
    for (size_t i = 0; i < NS_COUNT; i++) {
        char check[32];
        char path[64];
        struct stat st;
        snprintf(check, sizeof check, "ns %s new", NAMESPACES[i]);
        snprintf(path, sizeof path, "/proc/self/ns/%s", NAMESPACES[i]);
        if (stat(path, &st) != 0) fail(check, errno_name(errno));
        else if ((unsigned long long)st.st_ino == outer[i]) fail(check, "same as the launcher");
        else ok(check);
    }
}

static void check_pid1(void) {
    char comm[64];
    if (read_file("/proc/1/comm", comm, sizeof comm) == 0) {
        fail("pid 1 is bwrap", "cannot read /proc/1/comm");
        return;
    }
    trim_newline(comm);
    if (strcmp(comm, "bwrap") == 0) ok("pid 1 is bwrap");
    else fail("pid 1 is bwrap", comm);
}

static void check_net_devices(void) {
    char devices[8192];
    if (read_file("/proc/net/dev", devices, sizeof devices) == 0) {
        fail("only lo", "cannot read /proc/net/dev");
        return;
    }
    char others[256] = "";
    int has_lo = 0;
    int line_number = 0;
    for (char *line = strtok(devices, "\n"); line; line = strtok(NULL, "\n")) {
        if (++line_number <= 2) continue;
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = '\0';
        while (*line == ' ') line++;
        if (strcmp(line, "lo") == 0) {
            has_lo = 1;
            continue;
        }
        size_t used = strlen(others);
        snprintf(others + used, sizeof others - used, "%s%s", used ? "," : "", line);
    }
    if (others[0] != '\0') fail("only lo", others);
    else if (!has_lo) fail("only lo", "lo missing");
    else ok("only lo");
}

static void check_tcp_blocked(void) {
    int sock = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (sock < 0) {
        ok("tcp 127.0.0.1:3000 unreachable");
        return;
    }
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_port = htons(3000);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int connected = connect(sock, (struct sockaddr *)&addr, sizeof addr) == 0;
    close(sock);
    if (connected) fail("tcp 127.0.0.1:3000 unreachable", "connected");
    else ok("tcp 127.0.0.1:3000 unreachable");
}

static void check_nested_userns(void) {
    if (unshare(CLONE_NEWUSER) != 0) ok("nested user namespace blocked");
    else fail("nested user namespace blocked", "unshare(CLONE_NEWUSER) succeeded");
}

static void check_env(void) {
    if (getenv("LD_PRELOAD")) fail("env LD_PRELOAD absent", "LD_PRELOAD is set");
    else ok("env LD_PRELOAD absent");
    int has_ld = 0;
    for (char **entry = environ; entry && *entry; entry++) {
        if (strncmp(*entry, "LD_", 3) == 0) has_ld = 1;
    }
    if (has_ld) fail("env no LD_*", "an LD_ variable is set");
    else ok("env no LD_*");
    const char *tmpdir = getenv("TMPDIR");
    if (tmpdir && strcmp(tmpdir, "/tmp") == 0) ok("env TMPDIR=/tmp");
    else fail("env TMPDIR=/tmp", tmpdir ? tmpdir : "unset");
}

static void check_unix_connect(const char *path) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    size_t len = strlen(path);
    if (len >= sizeof addr.sun_path) {
        fail("unix connect via ro bind", "path does not fit sun_path");
        return;
    }
    memcpy(addr.sun_path, path, len + 1);
    int sock = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (sock < 0) {
        fail("unix connect via ro bind", errno_name(errno));
        return;
    }
    if (connect(sock, (struct sockaddr *)&addr, (socklen_t)sizeof addr) != 0) {
        fail("unix connect via ro bind", errno_name(errno));
        close(sock);
        return;
    }
    ok("unix connect via ro bind");
    char byte = 0;
    ssize_t got = read(sock, &byte, 1);
    int err = errno;
    close(sock);
    if (got == 1 && byte == 'k') ok("unix reply k");
    else fail("unix reply k", got < 0 ? errno_name(err) : "no k byte");
}

static void check_ro_bind_not_writable(const char *path) {
    char probe[sizeof ((struct sockaddr_un *)0)->sun_path + 3];
    const char *slash = strrchr(path, '/');
    int dir_len = slash ? (int)(slash - path) : 0;
    int written = snprintf(probe, sizeof probe, "%.*s/w", dir_len, path);
    if (written < 0 || (size_t)written >= sizeof probe) {
        fail("ro bind not writable", "path too long");
        return;
    }
    int fd = open(probe, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) {
        ok("ro bind not writable");
        return;
    }
    close(fd);
    unlink(probe);
    fail("ro bind not writable", "created a file next to the socket");
}

struct git_wt_paths {
    char wt_probe[WT_PATH_MAX];
    char git[WT_PATH_MAX];
    char git_probe[WT_PATH_MAX];
    char moved[WT_PATH_MAX];
    char config[WT_PATH_MAX];
};

static int wt_path(char out[WT_PATH_MAX], const char *wt, const char *suffix) {
    int written = snprintf(out, WT_PATH_MAX, "%s%s", wt, suffix);
    return written >= 0 && written < WT_PATH_MAX;
}

static int build_git_wt_paths(const char *wt, struct git_wt_paths *paths) {
    return wt_path(paths->wt_probe, wt, "/probe-w") && wt_path(paths->git, wt, "/.git")
        && wt_path(paths->git_probe, wt, "/.git/probe-w") && wt_path(paths->moved, wt, "/.git-moved")
        && wt_path(paths->config, wt, "/.git/config");
}

static void expect_create_write_unlink(const char *check, const char *path) {
    int fd = open(path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) {
        fail(check, errno_name(errno));
        return;
    }
    ssize_t written = write(fd, "x", 1);
    int write_err = errno;
    close(fd);
    if (unlink(path) != 0) fail(check, errno_name(errno));
    else if (written != 1) fail(check, written < 0 ? errno_name(write_err) : "short write");
    else ok(check);
}

static void expect_rename_busy(const char *from, const char *to) {
    const char *check = "rename .git EBUSY";
    if (rename(from, to) == 0) {
        if (rename(to, from) != 0) fail(check, "rename succeeded and could not be undone");
        else fail(check, "rename succeeded");
        return;
    }
    if (errno == EBUSY) ok(check);
    else fail(check, errno_name(errno));
}

static void expect_rmdir_busy(const char *path) {
    const char *check = "rmdir .git EBUSY";
    if (rmdir(path) == 0) fail(check, "rmdir succeeded");
    else if (errno == EBUSY) ok(check);
    else fail(check, errno_name(errno));
}

static void expect_open_write_erofs(const char *path) {
    const char *check = "write .git/config EROFS";
    int fd = open(path, O_WRONLY | O_APPEND | O_CLOEXEC);
    if (fd >= 0) {
        close(fd);
        fail(check, "opened for writing");
        return;
    }
    if (errno == EROFS) ok(check);
    else fail(check, errno_name(errno));
}

static void check_git_wt(const struct git_wt_paths *paths) {
    expect_create_write_unlink("wt writable", paths->wt_probe);
    expect_create_write_unlink(".git writable", paths->git_probe);
    expect_rename_busy(paths->git, paths->moved);
    expect_rmdir_busy(paths->git);
    expect_open_write_erofs(paths->config);
}

static int parse_inner_args(char **argv, unsigned long long outer[NS_COUNT]) {
    for (size_t i = 0; i < NS_COUNT; i++) {
        const char *arg = argv[i];
        size_t len = strlen(NAMESPACES[i]);
        if (strncmp(arg, NAMESPACES[i], len) != 0 || arg[len] != '=') return 0;
        const char *digits = arg + len + 1;
        if (*digits < '0' || *digits > '9') return 0;
        char *end;
        errno = 0;
        outer[i] = strtoull(digits, &end, 10);
        if (errno != 0 || *end != '\0') return 0;
    }
    return 1;
}

static int finish(const char *mode) {
    if (failures == 0) {
        printf("mw-sbx-probe: PASS %s\n", mode);
        return 0;
    }
    printf("mw-sbx-probe: FAIL %s\n", mode);
    return 1;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--outer") == 0) {
        common_checks();
        return finish("outer");
    }
    unsigned long long outer[NS_COUNT];
    if (argc == 2 + (int)NS_COUNT && strcmp(argv[1], "--inner") == 0 && parse_inner_args(argv + 2, outer)) {
        common_checks();
        check_ids();
        check_status();
        check_only_std_fds();
        check_namespaces(outer);
        check_pid1();
        check_net_devices();
        check_tcp_blocked();
        check_nested_userns();
        check_env();
        return finish("inner");
    }
    if (argc == 3 && strcmp(argv[1], "--connect") == 0 && strncmp(argv[2], EGRESS_ROOT, strlen(EGRESS_ROOT)) == 0) {
        check_ids();
        check_only_std_fds();
        check_unix_connect(argv[2]);
        check_ro_bind_not_writable(argv[2]);
        return finish("connect");
    }
    if (argc == 3 && strcmp(argv[1], "--git-wt") == 0 && strncmp(argv[2], WT_ROOT, strlen(WT_ROOT)) == 0) {
        struct git_wt_paths paths;
        if (build_git_wt_paths(argv[2], &paths)) {
            check_ids();
            check_only_std_fds();
            check_git_wt(&paths);
            return finish("git-wt");
        }
    }
    fprintf(stderr, "usage: mw-sbx-probe --outer | mw-sbx-probe --inner user=N mnt=N pid=N net=N ipc=N uts=N | mw-sbx-probe --connect /run/mw-sbx/<dir>/<socket> | mw-sbx-probe --git-wt /data/work/wt/<id>\n");
    return 2;
}
