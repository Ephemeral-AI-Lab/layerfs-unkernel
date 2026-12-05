// An ARM64 guest-only HTTP file server for the managed Workspace Preview.
// The separate Browser port form is for a user's own HTTP service.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

static const char page[] =
    "<!doctype html><html lang=en><meta charset=utf-8>"
    "<meta name=viewport content='width=device-width,initial-scale=1'>"
    "<title>Workspace Preview</title>"
    "<style>body{margin:0;background:#f5f2e8;color:#202b3d;font:1rem system-ui}"
    "main{max-width:36rem;margin:3rem auto;padding:1.5rem}"
    "h1{font-size:clamp(1.75rem,5vw,2.75rem);margin:.5rem 0}"
    "p{line-height:1.55}a{color:#163a77}</style><main>"
    "<h1>Workspace Preview</h1><p>The guest served this page from the"
    " active LayerFS Workspace. Create or edit <code>index.html</code> in"
    " Terminal, then reload to view your own page.</p>"
    "<p><a href='./README.md'>Open README.md</a></p></main>";

static int hex(char digit) {
    if (digit >= '0' && digit <= '9') return digit - '0';
    if (digit >= 'a' && digit <= 'f') return digit - 'a' + 10;
    if (digit >= 'A' && digit <= 'F') return digit - 'A' + 10;
    return -1;
}

static int decode_path(char *path) {
    char *encoded = path;
    char *decoded = path;
    while (*encoded && *encoded != '?') {
        unsigned char c = *encoded++;
        if (c == '%') {
            if (!encoded[0] || !encoded[1]) return -1;
            int hi = hex(encoded[0]);
            int lo = hex(encoded[1]);
            if (hi < 0 || lo < 0) return -1;
            c = (unsigned char)((hi << 4) | lo);
            encoded += 2;
        }
        if (c < 0x20 || c == 0x7f || c == '\\') return -1;
        *decoded++ = (char)c;
    }
    *decoded = 0;
    return 0;
}

/* Resolve each pathname component under the Workspace, without symlinks. */
static int open_file(int root, char *path, const char **basename) {
    char *save;
    int current = dup(root);
    if (current < 0) return -1;
    char *part = strtok_r(path, "/", &save);
    while (part) {
        if (*part == '.') {
            close(current);
            return -1;
        }
        char *next = strtok_r(NULL, "/", &save);
        int file = openat(current, part, O_RDONLY | O_NOFOLLOW | O_NONBLOCK |
                          (next ? O_DIRECTORY : 0));
        close(current);
        if (file < 0) return -1;
        current = file;
        *basename = part;
        part = next;
    }

    struct stat info;
    if (fstat(current, &info) == 0 && S_ISDIR(info.st_mode)) {
        int index = openat(current, "index.html", O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        close(current);
        *basename = "index.html";
        return index;
    }
    return current;
}

static const char *mime(const char *basename) {
    const char *ext = strrchr(basename, '.');
    if (!ext) return "application/octet-stream";
    if (!strcasecmp(ext, ".html") || !strcasecmp(ext, ".htm")) return "text/html; charset=utf-8";
    if (!strcasecmp(ext, ".txt") || !strcasecmp(ext, ".md")) return "text/plain; charset=utf-8";
    if (!strcasecmp(ext, ".css")) return "text/css; charset=utf-8";
    if (!strcasecmp(ext, ".js") || !strcasecmp(ext, ".mjs")) return "text/javascript; charset=utf-8";
    if (!strcasecmp(ext, ".json")) return "application/json";
    if (!strcasecmp(ext, ".svg")) return "image/svg+xml";
    if (!strcasecmp(ext, ".png")) return "image/png";
    if (!strcasecmp(ext, ".jpg") || !strcasecmp(ext, ".jpeg")) return "image/jpeg";
    if (!strcasecmp(ext, ".webp")) return "image/webp";
    if (!strcasecmp(ext, ".ico")) return "image/x-icon";
    if (!strcasecmp(ext, ".wasm")) return "application/wasm";
    return "application/octet-stream";
}

static int send_bytes(int peer, const void *data, size_t left) {
    const char *next = data;
    while (left) {
        ssize_t sent = write(peer, next, left);
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) return -1;
        left -= (size_t)sent;
        next += sent;
    }
    return 0;
}

static int respond(int peer, const char *status, const char *type, long long size) {
    char head[256];
    int len = snprintf(head, sizeof(head),
        "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %lld\r\n"
        "Connection: close\r\nCache-Control: no-store\r\n\r\n",
        status, type, size);
    return send_bytes(peer, head, (size_t)len);
}

static void message(int peer, const char *status, const char *type, const char *body, int head) {
    if (!respond(peer, status, type, (long long)strlen(body)) && !head) {
        send_bytes(peer, body, strlen(body));
    }
}

static void serve(int peer, int root) {
    char request[8192];
    size_t used = 0;
    char *line = NULL;
    while (!line && used < sizeof(request) - 1) {
        ssize_t got = read(peer, request + used, sizeof(request) - 1 - used);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return;
        used += (size_t)got;
        request[used] = 0;
        line = strstr(request, "\r\n");
    }
    if (!line) return;
    *line = 0;

    char *path = strchr(request, ' ');
    if (!path) return;
    *path++ = 0;
    int head = !strcmp(request, "HEAD");
    if (!head && strcmp(request, "GET")) {
        message(peer, "405 Method Not Allowed", "text/plain", "Use GET or HEAD.\n", 0);
        return;
    }
    char *version = strchr(path, ' ');
    if (!version) return;
    *version = 0;
    if (*path != '/' || decode_path(path) != 0) {
        message(peer, "400 Bad Request", "text/plain", "Invalid path.\n", head);
        return;
    }

    const int home = !strcmp(path, "/");
    const char *basename = "index.html";
    int file = open_file(root, path, &basename);
    struct stat info;
    if (file < 0 || fstat(file, &info) < 0 || !S_ISREG(info.st_mode)) {
        if (file >= 0) close(file);
        if (home) message(peer, "200 OK", "text/html; charset=utf-8", page, head);
        else message(peer, "404 Not Found", "text/plain", "Workspace file unavailable.\n", head);
        return;
    }
    if (!respond(peer, "200 OK", mime(basename), (long long)info.st_size) && !head) {
        char bytes[32 * 1024];
        off_t left = info.st_size;
        while (left > 0) {
            size_t amount = left > (off_t)sizeof(bytes) ? sizeof(bytes) : (size_t)left;
            ssize_t got = read(file, bytes, amount);
            if (got < 0 && errno == EINTR) continue;
            if (got <= 0 || send_bytes(peer, bytes, (size_t)got)) break;
            left -= got;
        }
    }
    close(file);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_IGN);
    int root = open(".", O_RDONLY | O_DIRECTORY);
    int server = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t size = sizeof(addr);
    if (root < 0 || server < 0 || bind(server, (struct sockaddr *)&addr, size) ||
        listen(server, 8) || getsockname(server, (struct sockaddr *)&addr, &size)) {
        perror("Preview server startup");
        return 1;
    }

    printf("Listening %u\n", ntohs(addr.sin_port));
    fflush(stdout);
    while (1) {
        int peer = accept(server, NULL, NULL);
        if (peer < 0) {
            if (errno == EINTR) continue;
            perror("Preview server accept");
            return 1;
        }
        pid_t child = fork();
        if (child == 0) {
            close(server);
            struct timeval timeout = {.tv_sec = 10};
            setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            setsockopt(peer, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
            serve(peer, root);
            close(peer);
            _exit(0);
        }
        close(peer);
    }
}
