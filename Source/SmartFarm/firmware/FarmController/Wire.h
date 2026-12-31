#pragma once

#include "Decision.h"

namespace smartfarm {

constexpr size_t MaxSamplePayload = 1024;
constexpr size_t StatusCapacity = 128;
constexpr size_t DecisionCapacity = 700;
constexpr size_t RunCapacity = 49;

struct Sample {
    char run[RunCapacity]{};
    uint32_t sequence = 0;
    Sensors sensors;
    Equipment equipment;
    Thresholds thresholds;
};

class SequenceTracker {
public:
    bool accept(const Sample& sample, bool& runChanged);

private:
    char currentRun_[RunCapacity]{};
    char previousRuns_[4][RunCapacity]{};
    size_t nextPreviousIndex_ = 0;
    uint32_t sequence_ = 0;
};

bool knownController(const char* controller);
bool isGreenhouseController(const char* controller);
bool decodeSample(const char* payload, size_t length, const char* controller, Sample& result);
size_t encodeStatus(char* buffer, const char* controller, const char* state, bool online);
size_t encodeDecision(char* buffer, const char* controller, const Decision& decision, const char* run, uint32_t sequence);

}  // namespace smartfarm
