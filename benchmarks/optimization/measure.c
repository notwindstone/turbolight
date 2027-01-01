// Start from a small process so the Python driver's peak RSS does not
// become the lower bound for each child on Linux.
#include <stdio.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static long long now_ns(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000000000LL + t.tv_nsec;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  long long start = now_ns();
  pid_t child = fork();
  if (child < 0) return 1;
  if (child == 0) {
    execv(argv[1], argv + 1);
    perror(argv[1]);
    _exit(127);
  }
  int status;
  struct rusage usage;
  if (wait4(child, &status, 0, &usage) < 0) return 1;
  long long cpu_us = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000000LL +
                     usage.ru_utime.tv_usec + usage.ru_stime.tv_usec;
  fprintf(stderr, "wall_ns=%lld peak_kib=%ld minor_faults=%ld cpu_us=%lld involuntary_switches=%ld\n",
          now_ns() - start, usage.ru_maxrss, usage.ru_minflt, cpu_us, usage.ru_nivcsw);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
