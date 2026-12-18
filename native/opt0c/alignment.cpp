#include "alignment.h"

#include <cmath>
#include <cstdint>
#include <limits>
#include <vector>

// The two-row Viterbi and flattened backpointers follow the fixed CrispASR
// src/align.cpp token-state kernel. Use the TorchAudio 2.10 terminal tie
// preference; a predecessor tie selects a maximum (pytorch/audio#4221).
Alignment align_ctc(const float* logits, int frames, int vocab, const int* tokens, int count,
                    int blank, int* path, float* scores) {
    if (!logits || !path || !scores || frames < 1 || frames > 550 || vocab < 1 || vocab > 8667 ||
        count < 0 || count > 550 || blank < 0 || blank >= vocab || (count && !tokens))
        return Alignment::invalid_input;
    if (count == 0)
        return Alignment::empty;
    int minimum_frames = count;
    const int states = 2 * count + 1;
    std::vector<int> labels(states, blank);
    std::vector<bool> can_skip(states);
    for (int i = 0; i < count; ++i) {
        if (tokens[i] < 0 || tokens[i] >= vocab || tokens[i] == blank)
            return Alignment::invalid_input;
        labels[2 * i + 1] = tokens[i];
        if (i > 0) {
            can_skip[2 * i + 1] = tokens[i] != tokens[i - 1];
            minimum_frames += !can_skip[2 * i + 1];
        }
    }
    if (minimum_frames > frames)
        return Alignment::insufficient_frames;

    const float unreachable = -std::numeric_limits<float>::infinity();
    std::vector<float> previous(states, unreachable), current(states);
    std::vector<float> maxima(frames), log_sums(frames);
    std::vector<uint8_t> back(static_cast<size_t>(frames) * states);
    for (int frame = 0; frame < frames; ++frame) {
        const float* row = logits + static_cast<size_t>(frame) * vocab;
        float maximum = unreachable;
        for (int v = 0; v < vocab; ++v) {
            if (!std::isfinite(row[v]))
                return Alignment::non_finite;
            if (row[v] > maximum)
                maximum = row[v];
        }
        double sum = 0;
        for (int v = 0; v < vocab; ++v)
            sum += std::exp(row[v] - maximum);
        maxima[frame] = maximum;
        log_sums[frame] = static_cast<float>(std::log(sum));
        auto emission = [&](int state) { return (row[labels[state]] - maximum) - log_sums[frame]; };
        if (frame == 0) {
            previous[0] = emission(0);
            previous[1] = emission(1);
            continue;
        }
        for (int state = 0; state < states; ++state) {
            uint8_t advance = 0;
            float best = previous[state];
            if (state && previous[state - 1] > best) {
                best = previous[state - 1];
                advance = 1;
            }
            if (can_skip[state] && previous[state - 2] > best) {
                best = previous[state - 2];
                advance = 2;
            }
            current[state] = best + emission(state);
            back[static_cast<size_t>(frame) * states + state] = advance;
        }
        previous.swap(current);
    }
    int state = previous[states - 1] > previous[states - 2] ? states - 1 : states - 2;
    if (!std::isfinite(previous[state]))
        return Alignment::non_finite;
    for (int frame = frames - 1; frame >= 0; --frame) {
        path[frame] = labels[state];
        scores[frame] = (logits[static_cast<size_t>(frame) * vocab + path[frame]] - maxima[frame]) - log_sums[frame];
        state -= back[static_cast<size_t>(frame) * states + state];
    }
    return Alignment::ok;
}
