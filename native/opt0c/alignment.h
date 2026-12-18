#pragma once

// Scores are natural-log probabilities on the selected frame labels.
enum class Alignment { ok, empty, insufficient_frames, invalid_input, non_finite };
Alignment align_ctc(const float* logits, int frames, int vocab, const int* tokens, int count,
                    int blank, int* path, float* scores);
