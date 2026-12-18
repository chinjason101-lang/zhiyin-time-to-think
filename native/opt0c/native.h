#pragma once

#include <cstdint>
#include <cstddef>

constexpr int max_frames = 550;
struct WindowEvidence {
    int token_count;
    int frames;
    int alignment;
    int token_ids[max_frames];
    float probabilities[max_frames];
    int path[max_frames];
    float scores[max_frames];
    double features;
    double encoder;
    double decoder;
    double projection;
    double forced_align;
};

struct firered_asr_context;
extern "C" firered_asr_context* opt0c_open(const char* model);
extern "C" void opt0c_close(firered_asr_context* ctx);
extern "C" int opt0c_decode(firered_asr_context* ctx, const int16_t* pcm, int count, WindowEvidence* result);
