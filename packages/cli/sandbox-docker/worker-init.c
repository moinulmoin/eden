#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>
#include <sys/wait.h>
#include <unistd.h>

static void interrupt(int signal) {
    (void)signal;
}

int main(int argc, char **argv) {
    if (getpid() != 1 || argc != 2) return 1;
    int relay = !strcmp(argv[1], "registries") || !strcmp(argv[1], "public");
    if (!relay && strcmp(argv[1], "none")) return 1;

    sigset_t blocked;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGCHLD);
    sigaddset(&blocked, SIGUSR1);
    struct sigaction action = {.sa_handler = interrupt};
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGUSR1, &action, NULL)) return 1;
    if (sigprocmask(SIG_BLOCK, &blocked, NULL)) return 1;
    int signals = signalfd(-1, &blocked, SFD_CLOEXEC);
    int timer = timerfd_create(CLOCK_BOOTTIME, TFD_CLOEXEC);
    struct itimerspec lifetime = {.it_value = {.tv_sec = 1200}};
    if (signals < 0 || timer < 0 || timerfd_settime(timer, 0, &lifetime, NULL)) return 1;

    pid_t child = -1;
    if (relay) {
        child = fork();
        if (child < 0) return 1;
        if (!child) {
            if (sigprocmask(SIG_UNBLOCK, &blocked, NULL)) _exit(1);
            execl("/usr/local/bin/node", "node", "/opt/eden-sandbox/worker.mjs", (char *)NULL);
            _exit(1);
        }
    }
    struct pollfd fds[] = {{.fd = timer, .events = POLLIN}, {.fd = signals, .events = POLLIN}};
    for (;;) {
        if (poll(fds, 2, -1) < 0) {
            if (errno == EINTR) continue;
            return 1;
        }
        if (fds[0].revents) return 0;
        struct signalfd_siginfo event;
        if (read(signals, &event, sizeof(event)) != sizeof(event)) return 1;
        if (event.ssi_signo == SIGUSR1) return 0;
        pid_t reaped;
        while ((reaped = waitpid(-1, NULL, WNOHANG)) > 0) {
            if (reaped == child) return 1;
        }
    }
}
