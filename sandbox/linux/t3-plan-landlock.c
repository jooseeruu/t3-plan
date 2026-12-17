/*
 * t3-plan-landlock — minimal Landlock LSM launcher for t3-plan's kernel sandbox.
 *
 * Usage:
 *   t3-plan-landlock --probe
 *       Print the kernel Landlock ABI version and exit 0 when ABI >= 1.
 *
 *   t3-plan-landlock [--rw DIR]... [--rw-file FILE]... [--scope-signals]
 *                    [--deny-tcp] -- PROGRAM [ARGS...]
 *       Restrict this process to read/execute-only filesystem access, except
 *       for the listed read-write directories and files, then execvp PROGRAM.
 *
 * Design notes:
 *   - UAPI constants are defined locally (and checked against the system
 *     headers when they are available) so the helper also builds against older
 *     kernel headers. Access rights are masked at runtime to the ABI reported by
 *     the running kernel, which keeps the helper forward and backward compatible.
 *   - ioctl on devices (ABI 5) is intentionally NOT handled: the goal is to block
 *     filesystem writes, not terminal ioctls.
 *   - Network is unrestricted unless --deny-tcp is given (ABI >= 4, TCP only).
 *   - Exit codes: 125 for setup failures (before exec), 127 if exec fails.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/types.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__has_include)
#if __has_include(<linux/landlock.h>)
#include <linux/landlock.h>
#define T3_HAVE_SYSTEM_LANDLOCK_H 1
#endif
#endif

#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif

#define T3_LL_CREATE_RULESET_VERSION (1U << 0)
#define T3_LL_RULE_PATH_BENEATH 1

#define T3_LL_FS_EXECUTE (1ULL << 0)
#define T3_LL_FS_WRITE_FILE (1ULL << 1)
#define T3_LL_FS_READ_FILE (1ULL << 2)
#define T3_LL_FS_READ_DIR (1ULL << 3)
#define T3_LL_FS_REMOVE_DIR (1ULL << 4)
#define T3_LL_FS_REMOVE_FILE (1ULL << 5)
#define T3_LL_FS_MAKE_CHAR (1ULL << 6)
#define T3_LL_FS_MAKE_DIR (1ULL << 7)
#define T3_LL_FS_MAKE_REG (1ULL << 8)
#define T3_LL_FS_MAKE_SOCK (1ULL << 9)
#define T3_LL_FS_MAKE_FIFO (1ULL << 10)
#define T3_LL_FS_MAKE_BLOCK (1ULL << 11)
#define T3_LL_FS_MAKE_SYM (1ULL << 12)
#define T3_LL_FS_REFER (1ULL << 13)    /* ABI 2 */
#define T3_LL_FS_TRUNCATE (1ULL << 14) /* ABI 3 */

#define T3_LL_NET_BIND_TCP (1ULL << 0)    /* ABI 4 */
#define T3_LL_NET_CONNECT_TCP (1ULL << 1) /* ABI 4 */

#define T3_LL_SCOPE_SIGNAL (1ULL << 1) /* ABI 6 */

#ifdef T3_HAVE_SYSTEM_LANDLOCK_H
_Static_assert(LANDLOCK_ACCESS_FS_EXECUTE == T3_LL_FS_EXECUTE, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_WRITE_FILE == T3_LL_FS_WRITE_FILE, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_READ_FILE == T3_LL_FS_READ_FILE, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_READ_DIR == T3_LL_FS_READ_DIR, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_REMOVE_DIR == T3_LL_FS_REMOVE_DIR, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_REMOVE_FILE == T3_LL_FS_REMOVE_FILE, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_CHAR == T3_LL_FS_MAKE_CHAR, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_DIR == T3_LL_FS_MAKE_DIR, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_REG == T3_LL_FS_MAKE_REG, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_SOCK == T3_LL_FS_MAKE_SOCK, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_FIFO == T3_LL_FS_MAKE_FIFO, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_BLOCK == T3_LL_FS_MAKE_BLOCK, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_FS_MAKE_SYM == T3_LL_FS_MAKE_SYM, "Landlock UAPI mismatch");
#ifdef LANDLOCK_ACCESS_FS_REFER
_Static_assert(LANDLOCK_ACCESS_FS_REFER == T3_LL_FS_REFER, "Landlock UAPI mismatch");
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
_Static_assert(LANDLOCK_ACCESS_FS_TRUNCATE == T3_LL_FS_TRUNCATE, "Landlock UAPI mismatch");
#endif
#ifdef LANDLOCK_ACCESS_NET_BIND_TCP
_Static_assert(LANDLOCK_ACCESS_NET_BIND_TCP == T3_LL_NET_BIND_TCP, "Landlock UAPI mismatch");
_Static_assert(LANDLOCK_ACCESS_NET_CONNECT_TCP == T3_LL_NET_CONNECT_TCP, "Landlock UAPI mismatch");
#endif
#ifdef LANDLOCK_SCOPE_SIGNAL
_Static_assert(LANDLOCK_SCOPE_SIGNAL == T3_LL_SCOPE_SIGNAL, "Landlock UAPI mismatch");
#endif
#endif

/* Superset of every ruleset attribute version (v1: fs, v4: net, v6: scoped).
 * The kernel accepts a larger struct as long as unknown trailing fields are 0. */
struct t3_ruleset_attr {
  __u64 handled_access_fs;
  __u64 handled_access_net;
  __u64 scoped;
};

struct t3_path_beneath_attr {
  __u64 allowed_access;
  __s32 parent_fd;
} __attribute__((packed));

#define T3_FS_READ_ONLY (T3_LL_FS_EXECUTE | T3_LL_FS_READ_FILE | T3_LL_FS_READ_DIR)
#define T3_FS_FILE_RW (T3_LL_FS_READ_FILE | T3_LL_FS_WRITE_FILE | T3_LL_FS_TRUNCATE)
#define T3_MAX_PATHS 64

static int ll_create_ruleset(const struct t3_ruleset_attr *attr, size_t size, __u32 flags) {
  return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}

static int ll_add_rule(int ruleset_fd, int rule_type, const void *rule_attr, __u32 flags) {
  return (int)syscall(__NR_landlock_add_rule, ruleset_fd, rule_type, rule_attr, flags);
}

static int ll_restrict_self(int ruleset_fd, __u32 flags) {
  return (int)syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

static int query_abi(void) {
  int abi = ll_create_ruleset(NULL, 0, T3_LL_CREATE_RULESET_VERSION);
  return abi < 0 ? -errno : abi;
}

static __u64 handled_fs_for_abi(int abi) {
  __u64 handled = T3_LL_FS_EXECUTE | T3_LL_FS_WRITE_FILE | T3_LL_FS_READ_FILE | T3_LL_FS_READ_DIR |
                  T3_LL_FS_REMOVE_DIR | T3_LL_FS_REMOVE_FILE | T3_LL_FS_MAKE_CHAR | T3_LL_FS_MAKE_DIR |
                  T3_LL_FS_MAKE_REG | T3_LL_FS_MAKE_SOCK | T3_LL_FS_MAKE_FIFO | T3_LL_FS_MAKE_BLOCK |
                  T3_LL_FS_MAKE_SYM;
  if (abi >= 2) handled |= T3_LL_FS_REFER;
  if (abi >= 3) handled |= T3_LL_FS_TRUNCATE;
  return handled;
}

static void die_setup(const char *what, const char *detail) {
  if (detail) {
    fprintf(stderr, "[t3-plan-landlock] %s: %s\n", what, detail);
  } else {
    fprintf(stderr, "[t3-plan-landlock] %s\n", what);
  }
  exit(125);
}

static int add_path_rule(int ruleset_fd, const char *path, __u64 access, int required) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    if (required) {
      fprintf(stderr, "[t3-plan-landlock] cannot open %s: %s\n", path, strerror(errno));
      return -1;
    }
    return 0;
  }
  struct t3_path_beneath_attr attr = {.allowed_access = access, .parent_fd = fd};
  int rc = ll_add_rule(ruleset_fd, T3_LL_RULE_PATH_BENEATH, &attr, 0);
  int saved = errno;
  close(fd);
  if (rc != 0) {
    fprintf(stderr, "[t3-plan-landlock] cannot add rule for %s: %s\n", path, strerror(saved));
    return -1;
  }
  return 0;
}

static int is_directory(const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

static void usage(void) {
  fprintf(stderr,
          "usage: t3-plan-landlock --probe\n"
          "       t3-plan-landlock [--rw DIR]... [--rw-file FILE]... [--scope-signals] [--deny-tcp] -- PROGRAM [ARGS...]\n");
}

int main(int argc, char **argv) {
  const char *rw_dirs[T3_MAX_PATHS];
  const char *rw_files[T3_MAX_PATHS];
  int rw_dir_count = 0;
  int rw_file_count = 0;
  int scope_signals = 0;
  int deny_tcp = 0;
  int cmd_index = -1;

  if (argc >= 2 && strcmp(argv[1], "--probe") == 0) {
    int abi = query_abi();
    if (abi < 1) {
      fprintf(stderr, "[t3-plan-landlock] Landlock unavailable: %s\n", strerror(abi < 0 ? -abi : ENOSYS));
      return 1;
    }
    printf("%d\n", abi);
    return 0;
  }

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      cmd_index = i + 1;
      break;
    }
    if (strcmp(argv[i], "--rw") == 0 && i + 1 < argc) {
      if (rw_dir_count >= T3_MAX_PATHS) die_setup("too many --rw paths", NULL);
      rw_dirs[rw_dir_count++] = argv[++i];
    } else if (strcmp(argv[i], "--rw-file") == 0 && i + 1 < argc) {
      if (rw_file_count >= T3_MAX_PATHS) die_setup("too many --rw-file paths", NULL);
      rw_files[rw_file_count++] = argv[++i];
    } else if (strcmp(argv[i], "--scope-signals") == 0) {
      scope_signals = 1;
    } else if (strcmp(argv[i], "--deny-tcp") == 0) {
      deny_tcp = 1;
    } else {
      usage();
      die_setup("unknown argument", argv[i]);
    }
  }

  if (cmd_index < 0 || cmd_index >= argc) {
    usage();
    die_setup("missing program after --", NULL);
  }

  int abi = query_abi();
  if (abi < 1) die_setup("Landlock is not available on this kernel", strerror(abi < 0 ? -abi : ENOSYS));

  struct t3_ruleset_attr ruleset = {0};
  ruleset.handled_access_fs = handled_fs_for_abi(abi);
  if (deny_tcp) {
    if (abi < 4) die_setup("--deny-tcp requires Landlock ABI >= 4", NULL);
    ruleset.handled_access_net = T3_LL_NET_BIND_TCP | T3_LL_NET_CONNECT_TCP;
  }
  if (scope_signals && abi >= 6) {
    ruleset.scoped = T3_LL_SCOPE_SIGNAL;
  }

  int ruleset_fd = ll_create_ruleset(&ruleset, sizeof(ruleset), 0);
  if (ruleset_fd < 0) die_setup("landlock_create_ruleset failed", strerror(errno));

  const __u64 handled = ruleset.handled_access_fs;

  /* Whole filesystem: read + execute only. */
  if (add_path_rule(ruleset_fd, "/", T3_FS_READ_ONLY & handled, 1) != 0) {
    die_setup("cannot grant read-only access to /", NULL);
  }

  for (int i = 0; i < rw_dir_count; i++) {
    if (!is_directory(rw_dirs[i])) die_setup("--rw path is not a directory", rw_dirs[i]);
    if (add_path_rule(ruleset_fd, rw_dirs[i], handled, 1) != 0) die_setup("cannot grant read-write directory", rw_dirs[i]);
  }

  for (int i = 0; i < rw_file_count; i++) {
    if (is_directory(rw_files[i])) die_setup("--rw-file path is a directory", rw_files[i]);
    /* Optional: device nodes like /dev/tty may be unavailable without a terminal. */
    if (add_path_rule(ruleset_fd, rw_files[i], T3_FS_FILE_RW & handled, 0) != 0) {
      die_setup("cannot grant read-write file", rw_files[i]);
    }
  }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die_setup("prctl(PR_SET_NO_NEW_PRIVS) failed", strerror(errno));
  if (ll_restrict_self(ruleset_fd, 0) != 0) die_setup("landlock_restrict_self failed", strerror(errno));
  close(ruleset_fd);

  execvp(argv[cmd_index], &argv[cmd_index]);
  fprintf(stderr, "[t3-plan-landlock] exec %s failed: %s\n", argv[cmd_index], strerror(errno));
  return 127;
}
