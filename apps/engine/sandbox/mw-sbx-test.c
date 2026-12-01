#define realpath mw_test_realpath
#define main mw_sbx_main
#include "mw-sbx.c"
#undef main
#include <sys/wait.h>

char *mw_test_realpath(const char *restrict name, char *restrict resolved) {
    (void)resolved;
    if (!name || name[0] != '/') {
        errno = ENOENT;
        return NULL;
    }
    char *out = malloc(strlen(name) + 2);
    if (!out) return NULL;
    size_t n = 0;
    const char *p = name;
    while (*p) {
        while (*p == '/') p++;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t len = (size_t)(p - start);
        if (len == 0 || (len == 1 && start[0] == '.')) continue;
        if (len == 2 && start[0] == '.' && start[1] == '.') {
            while (n > 0 && out[n - 1] != '/') n--;
            if (n > 0) n--;
            continue;
        }
        out[n++] = '/';
        memcpy(out + n, start, len);
        n += len;
    }
    if (n == 0) out[n++] = '/';
    out[n] = '\0';
    return out;
}

static const char *const ACCEPTED[] = {
    "ro /run/mw-sbx/a",
    "rw /data/work/wt/a",
    "rw /data/work/wt/a/sub",
    "rw /data/work/repos/a",
    "rw /data/sbx-home/a",
    "ro /app",
    "ro /etc",
    "ro /usr/local/lib",
    "ro /data/tools/bin",
    "rw /data/shared",
    "rw /data/work/wt/a\ncwd /data/work/wt/a/sub",
    "cwd /tmp",
    "rw /data/work/wt/a\nrw /data/work/wt/a/.git\nro /data/work/wt/a/.git/config\nro /data/work/wt/a/.git/hooks",
    "rw /data/work/wt/a\nrw /data/work/wt/ab",
    "rw /data/work/wt/ab\nrw /data/work/wt/a",
    "ro /data/work/wt/a\nrw /data/work/wt/a/.git",
};

static const char *const SHADOWED[] = {
    "ro /data/work/wt/a/.git/config\nrw /data/work/wt/a",
    "rw /data/work/wt/a\nrw /data/work/wt/a",
    "ro /data/work/wt/a\nro /data/work/wt/a",
    "rw /data/work/wt/a/.git\nro /data/work/wt/a",
};
#define SHADOWED_REFUSAL "bind is shadowed by a later bind"

static const char *const REFUSED[] = {
    "rw /run/mw-sbx/a",
    "ro /run/mw-sbx/a/b",
    "ro /run/mw-sbx",
    "ro /run/mw-sbx/",
    "ro /run",
    "ro /run/user",
    "ro /tmp",
    "ro /tmp/x",
    "ro /home",
    "ro /home/rerun",
    "rw /app",
    "rw /app/x",
    "rw /etc",
    "rw /usr/local",
    "rw /usr/local/bin",
    "rw /data/tools/bin",
    "rw /data/mcp-packages",
    "rw /data/work/wt",
    "rw /data/work",
    "rw /data/work/repos",
    "rw /data/sbx-home",
    "rw /data/work/wt/a/../b",
    "rw /data/work/other/a",
    "xx /data/shared",
    "rw  /data/shared",
    "cwd /tmp/x",
    "rw /data/sharedx",
    "ro /data/sharedx",
};

static int failed;
static int passed;

static void report(int ok, const char *label, const char *spec, const char *detail) {
    printf("mw-sbx-test: %s %s: ", ok ? "ok" : "FAIL", label);
    for (const char *c = spec; *c; c++) {
        if (*c == '\n') fputs("\\n", stdout);
        else putchar(*c);
    }
    printf("%s%s\n", detail[0] ? " -> " : "", detail);
    if (ok) passed++;
    else failed++;
}

static void run_case(const char *spec, int expected, const char *needle) {
    int fds[2];
    if (pipe(fds) != 0) {
        report(0, "pipe", spec, strerror(errno));
        return;
    }
    fflush(stdout);
    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        report(0, "fork", spec, strerror(errno));
        return;
    }
    if (pid == 0) {
        close(fds[0]);
        if (dup2(fds[1], STDERR_FILENO) < 0) _exit(99);
        char *copy = strdup(spec);
        if (!copy) _exit(98);
        struct bind binds[MAX_BINDS];
        const char *cwd = "/tmp";
        parse_spec(copy, binds, &cwd);
        _exit(0);
    }
    close(fds[1]);
    char err[MAX_LINE + 256];
    size_t used = 0;
    for (;;) {
        ssize_t got = read(fds[0], err + used, sizeof err - 1 - used);
        if (got <= 0) break;
        used += (size_t)got;
        if (used == sizeof err - 1) break;
    }
    close(fds[0]);
    err[used] = '\0';
    err[strcspn(err, "\n")] = '\0';
    int status = 0;
    if (waitpid(pid, &status, 0) != pid) {
        report(0, "waitpid", spec, strerror(errno));
        return;
    }
    const char *label = expected == 0 ? "accept" : "refuse";
    if (!WIFEXITED(status)) {
        report(0, label, spec, "child did not exit normally");
        return;
    }
    int code = WEXITSTATUS(status);
    if (code != expected) {
        char detail[MAX_LINE + 320];
        snprintf(detail, sizeof detail, "exit %d, stderr: %s", code, err);
        report(0, label, spec, detail);
        return;
    }
    if (expected == 125 && strncmp(err, "mw-sbx: refused: ", 17) != 0) {
        report(0, label, spec, "stderr does not start with mw-sbx: refused: ");
        return;
    }
    if (needle && !strstr(err, needle)) {
        report(0, label, spec, "stderr does not contain the expected refusal");
        return;
    }
    report(1, label, spec, err);
}

static void env_case(void) {
    char *input[] = {
        "PATH=/usr/bin", "LD_PRELOAD=/nonexistent.so", "LD_LIBRARY_PATH=/x", "LD_AUDIT=/x", "GCONV_PATH=/x",
        "GLIBC_TUNABLES=x", "LOCPATH=/x", "MALLOC_ARENA_MAX=1", "MALLOC_CHECK_=3", "HOSTALIASES=/x",
        "RES_OPTIONS=x", "LOCALDOMAIN=x", "NLSPATH=/x", "TMPDIR=/evil", "LD_BROKEN", "HOME=/h",
        "XLD_PRELOAD=keep", "GETCONF_DIR=/x", "NIS_PATH=x", "RESOLV_HOST_CONF=/x", "TZDIR=/x", NULL,
    };
    static const char *const expected[] = { "PATH=/usr/bin", "HOME=/h", "XLD_PRELOAD=keep", "TMPDIR=/tmp" };
    size_t expected_count = sizeof expected / sizeof expected[0];
    char **out = scrubbed_environ(input);
    size_t n = 0;
    int same = 1;
    for (; out[n]; n++) {
        if (n >= expected_count || strcmp(out[n], expected[n]) != 0) same = 0;
    }
    if (n != expected_count) same = 0;
    free(out);
    report(same, "env", "scrubbed_environ", same ? "" : "output differs from PATH, HOME, XLD_PRELOAD, TMPDIR=/tmp");
}

int main(void) {
    for (size_t i = 0; i < sizeof ACCEPTED / sizeof ACCEPTED[0]; i++) run_case(ACCEPTED[i], 0, NULL);
    for (size_t i = 0; i < sizeof REFUSED / sizeof REFUSED[0]; i++) run_case(REFUSED[i], 125, NULL);
    for (size_t i = 0; i < sizeof SHADOWED / sizeof SHADOWED[0]; i++) run_case(SHADOWED[i], 125, SHADOWED_REFUSAL);
    env_case();
    if (failed) {
        printf("mw-sbx-test: FAIL %d of %d\n", failed, failed + passed);
        return 1;
    }
    printf("mw-sbx-test: PASS %d\n", passed);
    return 0;
}
