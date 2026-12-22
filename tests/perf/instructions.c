/* The instructions each process has run so far, one line per process id given. */
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    struct rusage_info_v4 usage = {0};
    proc_pid_rusage(atoi(argv[i]), RUSAGE_INFO_V4, (rusage_info_t *)&usage);
    printf("%llu\n", usage.ri_instructions);
  }
}
