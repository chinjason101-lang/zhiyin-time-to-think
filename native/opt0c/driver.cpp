#include "native.h"

#include <chrono>
#include <cstdio>
#include <fcntl.h>
#include <io.h>
#include <memory>
#include <vector>

template <class T>
static bool write_binary(const T& value) {
    return std::fwrite(&value, sizeof(value), 1, stdout) == 1;
}

int main(int argc, char** argv) {
    if (argc != 2 || _setmode(_fileno(stdin), _O_BINARY) < 0 || _setmode(_fileno(stdout), _O_BINARY) < 0)
        return 2;
    // Wait until the parent has attached the kill-on-close Windows job.
    if (std::getc(stdin) != 'G')
        return 2;
    const auto start = std::chrono::steady_clock::now();
    std::unique_ptr<firered_asr_context, decltype(&opt0c_close)> ctx(opt0c_open(argv[1]), opt0c_close);
    if (!ctx)
        return 3;
    const double loading = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    const uint32_t evidence_size = sizeof(WindowEvidence);
    if (!write_binary(evidence_size) || !write_binary(loading) || std::fflush(stdout))
        return 4;
    int32_t count;
    while (std::fread(&count, sizeof(count), 1, stdin) == 1 && count != 0) {
        if (count < 400 || count > 22 * 16000)
            return 4;
        std::vector<int16_t> pcm(count);
        if (std::fread(pcm.data(), sizeof(int16_t), pcm.size(), stdin) != pcm.size())
            return 4;
        WindowEvidence evidence{};
        const int32_t status = opt0c_decode(ctx.get(), pcm.data(), count, &evidence);
        if (!write_binary(status) || !write_binary(evidence) || std::fflush(stdout))
            return 4;
    }
}
