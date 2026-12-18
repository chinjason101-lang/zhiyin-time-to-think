#include "alignment.h"
#include "firered_asr.h"
#include "native.h"

#include <chrono>
#include <cstdint>
#include <cstring>
#include <memory>
#include <vector>

static void on_phase(const char* name, double seconds, void* user) {
    auto& result = *static_cast<WindowEvidence*>(user);
    if (std::strcmp(name, "fbank") == 0)
        result.features += seconds;
    else if (std::strcmp(name, "encoder") == 0 || std::strcmp(name, "conv2d_subsample") == 0)
        result.encoder += seconds;
    else if (std::strcmp(name, "decoder") == 0)
        result.decoder += seconds;
    else if (std::strcmp(name, "ctc_projection") == 0)
        result.projection += seconds;
}

static void on_logits(const float* logits, int frames, int vocab, const int* ids, int count, void* user) {
    auto& result = *static_cast<WindowEvidence*>(user);
    const auto start = std::chrono::steady_clock::now();
    std::vector<int> tokens;
    for (int i = 0; i < count; ++i)
        if (ids[i] != 0)
            tokens.push_back(ids[i]);
    result.frames = frames;
    result.alignment = static_cast<int>(align_ctc(logits, frames, vocab, tokens.data(),
                                        static_cast<int>(tokens.size()), 0, result.path, result.scores));
    result.forced_align = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
}

extern "C" __declspec(dllexport) size_t opt0c_evidence_size() { return sizeof(WindowEvidence); }

extern "C" __declspec(dllexport) firered_asr_context* opt0c_open(const char* model) {
    try {
        auto* context = firered_asr_init_from_file(model, {8, 1, false, 3});
        if (context)
            firered_asr_set_official_aed_beam(context);
        return context;
    } catch (...) {
        return nullptr;
    }
}

extern "C" __declspec(dllexport) void opt0c_close(firered_asr_context* ctx) { firered_asr_free(ctx); }

extern "C" __declspec(dllexport) int opt0c_decode(firered_asr_context* ctx, const int16_t* pcm, int count,
                                                  WindowEvidence* result) {
    if (!ctx || !pcm || !result || count < 400 || count > 22 * 16000)
        return -1;
    *result = {};
    result->alignment = -1;
    int status = -2;
    try {
        std::vector<float> audio(count);
        for (int i = 0; i < count; ++i)
            audio[i] = pcm[i] * (1.f / 32768.f);
        firered_asr_set_phase_observer(on_phase, result);
        firered_asr_set_ctc_observer(ctx, on_logits, result);
        std::unique_ptr<firered_asr_result, decltype(&firered_asr_result_free)> decoded(
            firered_asr_transcribe_with_probs(ctx, audio.data(), count), firered_asr_result_free);
        if (decoded && decoded->n_tokens >= 0 && decoded->n_tokens <= max_frames) {
            result->token_count = decoded->n_tokens;
            if (result->token_count) {
                std::memcpy(result->token_ids, decoded->token_ids, result->token_count * sizeof(int));
                std::memcpy(result->probabilities, decoded->token_probs, result->token_count * sizeof(float));
            }
            status = 0;
        }
    } catch (...) {
        status = -3;
    }
    firered_asr_set_ctc_observer(ctx, nullptr, nullptr);
    firered_asr_set_phase_observer(nullptr, nullptr);
    return status;
}

extern "C" __declspec(dllexport) int opt0c_align(const float* logits, int frames, int vocab, const int* ids, int count,
                                                 int blank, int* path, float* scores) {
    try {
        return static_cast<int>(align_ctc(logits, frames, vocab, ids, count, blank, path, scores));
    } catch (...) {
        return -1;
    }
}
