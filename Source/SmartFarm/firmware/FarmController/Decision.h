#pragma once

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>

namespace smartfarm {

constexpr uint32_t SampleTimeoutMs = 5000;

struct Sensors {
    float soilA = NAN;
    float soilB = NAN;
    float temperatureC = NAN;
    float humidityPct = NAN;
    float sunPct = NAN;
    float rainMmH = NAN;
    float tankPct = NAN;
    float flowLpm = NAN;
    // Observational zone means. Irrigation and emergency decisions do not depend on NPK.
    float nitrogenMgKg = NAN;
    float phosphorusMgKg = NAN;
    float potassiumMgKg = NAN;
};

struct Equipment {
    bool pump = false;
    bool irrigation = false;
    bool ventilation = false;
    bool lighting = false;
};

struct Thresholds {
    float soilOn = 27;
    float soilOff = 42;
    float heatOn = 29;
    float humidityOn = 84;
    float fireTempOn = 55;
    float tankMin = 12;
};

struct Actuators {
    bool irrigation = false;
    bool ventilation = false;
    bool lighting = false;
};

struct Decision {
    Actuators actuators;
    const char* reason = "idle";
    std::array<const char*, 10> warnings{};
    size_t warningCount = 0;

    void warn(const char* code) {
        if (warningCount < warnings.size()) {
            warnings[warningCount++] = code;
        }
    }
};

class Controller {
public:
    Decision update(const Sensors& sensors, const Equipment& equipment,
        const Thresholds& thresholds, bool greenhouse, uint32_t nowMs);
    bool applyFailsafe(bool connected, uint32_t nowMs);
    const Actuators& outputs() const { return outputs_; }

private:
    Actuators outputs_;
    uint32_t lastSampleMs_ = 0;
    unsigned noFlowSamples_ = 0;
    bool hasSample_ = false;
    bool routineIrrigation_ = false;
};

bool validThresholds(const Thresholds& thresholds);

}  // namespace smartfarm
