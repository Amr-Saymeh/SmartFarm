// Generated from the shared Decision and Wire code and the browser board inputs.

// Rebuild with Export-BrowserWokwi.ps1 after changing the firmware sources.

#include <Arduino.h>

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

#include <algorithm>
#include <cstring>

namespace smartfarm {
namespace {

bool inRange(float value, float minimum, float maximum) {
    return std::isfinite(value) && value >= minimum && value <= maximum;
}

bool percent(float value) {
    return inRange(value, 0, 100);
}

float soilReading(const Sensors& sensors, Decision& decision) {
    const bool hasA = percent(sensors.soilA);
    const bool hasB = percent(sensors.soilB);
    if (hasA && hasB) {
        // Two disagreeing probes cannot establish which reading is reliable.
        if (std::fabs(sensors.soilA - sensors.soilB) > 22) {
            decision.warn("soil_probe_disagreement");
            return NAN;
        }
        return (sensors.soilA + sensors.soilB) * 0.5f;
    }
    if (hasA || hasB) {
        decision.warn(hasA ? "soil_probe_b_fault" : "soil_probe_a_fault");
        return hasA ? sensors.soilA : sensors.soilB;
    }
    decision.warn("soil_probes_unavailable");
    return NAN;
}

}  // namespace

bool validThresholds(const Thresholds& thresholds) {
    return percent(thresholds.soilOn) && percent(thresholds.soilOff)
        && thresholds.soilOn < thresholds.soilOff && inRange(thresholds.heatOn, 5, 60)
        && percent(thresholds.humidityOn) && inRange(thresholds.fireTempOn, 35, 100)
        && percent(thresholds.tankMin) && thresholds.tankMin > 0;
}

Decision Controller::update(const Sensors& sensors, const Equipment& equipment,
    const Thresholds& thresholds, bool greenhouse, uint32_t nowMs) {
    lastSampleMs_ = nowMs;
    hasSample_ = true;
    Decision decision;

    const float soil = soilReading(sensors, decision);
    const bool temperatureValid = inRange(sensors.temperatureC, -50, 120);
    const bool humidityValid = percent(sensors.humidityPct);
    const bool rainValid = inRange(sensors.rainMmH, 0, 500);
    const bool tankValid = percent(sensors.tankPct);
    const bool sunValid = percent(sensors.sunPct);
    const bool fireDetected = temperatureValid && sensors.temperatureC >= thresholds.fireTempOn;
    const bool waterAvailable = tankValid && sensors.tankPct >= thresholds.tankMin;
    const bool waterEquipmentHealthy = equipment.pump && equipment.irrigation;
    const bool wasWatering = routineIrrigation_;
    routineIrrigation_ = false;

    if (!tankValid) {
        decision.warn("tank_sensor_unavailable");
    } else if (!waterAvailable) {
        decision.warn("tank_low");
    }
    if (!waterEquipmentHealthy) {
        decision.warn("irrigation_equipment_fault");
    }
    if (fireDetected) {
        decision.warn("fire_confirmed");
        decision.actuators.irrigation = waterAvailable && waterEquipmentHealthy;
        decision.reason = decision.actuators.irrigation ? "fire_emergency_sprinklers" : "fire_water_unavailable";
    } else if (!waterAvailable) {
        decision.reason = "water_lockout";
    } else if (!waterEquipmentHealthy) {
        decision.reason = "equipment_lockout";
    } else if (!greenhouse && !rainValid) {
        decision.warn("rain_sensor_unavailable");
        decision.reason = "weather_unverified";
    } else if (!greenhouse && sensors.rainMmH >= 0.8f) {
        decision.reason = "rain_pause";
    } else if (!std::isfinite(soil)) {
        decision.reason = "soil_unverified";
    } else {
        routineIrrigation_ = wasWatering ? soil < thresholds.soilOff : soil <= thresholds.soilOn;
        decision.actuators.irrigation = routineIrrigation_;
        if (decision.actuators.irrigation) {
            decision.reason = wasWatering ? "watering_until_target" : "dry_soil";
        } else if (wasWatering) {
            decision.reason = "soil_target_reached";
        }
    }

    if (greenhouse && !fireDetected) {
        const float temperatureThreshold = thresholds.heatOn - (outputs_.ventilation ? 2.0f : 0.0f);
        const float humidityThreshold = thresholds.humidityOn - (outputs_.ventilation ? 5.0f : 0.0f);
        const bool hot = temperatureValid && sensors.temperatureC >= temperatureThreshold;
        const bool humid = humidityValid && sensors.humidityPct >= humidityThreshold;
        decision.actuators.ventilation = equipment.ventilation && (hot || humid);
        if (!temperatureValid || !humidityValid) {
            decision.warn("greenhouse_sensor_fault");
        }
        if (!equipment.ventilation) {
            decision.warn("ventilation_equipment_fault");
        }
        if (decision.actuators.ventilation && std::strcmp(decision.reason, "idle") == 0) {
            decision.reason = "greenhouse_ventilation";
        }
    }

    if (!sunValid) {
        decision.warn("light_sensor_unavailable");
    }
    if (!equipment.lighting) {
        decision.warn("lighting_equipment_fault");
    }
    decision.actuators.lighting = equipment.lighting && sunValid && !fireDetected
        && (outputs_.lighting ? sensors.sunPct < 36.0f : sensors.sunPct <= 22.0f);
    if (decision.actuators.lighting && std::strcmp(decision.reason, "idle") == 0) {
        decision.reason = "low_sunlight";
    }

    const bool flowValid = inRange(sensors.flowLpm, 0, 1000);
    const bool expectedFlow = outputs_.irrigation && decision.actuators.irrigation;
    if (!flowValid) {
        decision.warn("flow_sensor_unavailable");
    }
    noFlowSamples_ = expectedFlow && flowValid && sensors.flowLpm < 0.1f
        ? std::min(noFlowSamples_ + 1, 3u) : 0;
    if (noFlowSamples_ >= 3) {
        decision.warn("flow_missing_while_watering");
    }

    outputs_ = decision.actuators;
    return decision;
}

bool Controller::applyFailsafe(bool connected, uint32_t nowMs) {
    if (!hasSample_ || (connected && nowMs - lastSampleMs_ < SampleTimeoutMs)) {
        return false;
    }
    outputs_ = {};
    noFlowSamples_ = 0;
    hasSample_ = false;
    routineIrrigation_ = false;
    return true;
}

}  // namespace smartfarm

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

#include <ArduinoJson.h>
#include <cstring>

namespace smartfarm {
namespace {

bool numberOrNull(JsonVariantConst value, float& target) {
    if (value.isNull()) {
        target = NAN;
    } else if (value.is<float>()) {
        target = value.as<float>();
        return std::isfinite(target);
    } else {
        return false;
    }
    return true;
}

bool optionalThreshold(JsonVariantConst value, float& target) {
    return value.isNull() || numberOrNull(value, target);
}

// Missing or invalid nutrient telemetry must never block a fresh control frame.
float nutrientOrMissing(JsonVariantConst value) {
    float reading = NAN;
    return numberOrNull(value, reading) && reading >= 0.0f && reading <= 500.0f ? reading : NAN;
}

bool decodeSensors(JsonObjectConst object, Sensors& result) {
    result.nitrogenMgKg = nutrientOrMissing(object["nitrogenMgKg"]);
    result.phosphorusMgKg = nutrientOrMissing(object["phosphorusMgKg"]);
    result.potassiumMgKg = nutrientOrMissing(object["potassiumMgKg"]);
    return !object.isNull() && numberOrNull(object["soilA"], result.soilA)
        && numberOrNull(object["soilB"], result.soilB)
        && numberOrNull(object["temperatureC"], result.temperatureC)
        && numberOrNull(object["humidityPct"], result.humidityPct)
        && numberOrNull(object["sunPct"], result.sunPct)
        && numberOrNull(object["rainMmH"], result.rainMmH)
        && numberOrNull(object["tankPct"], result.tankPct)
        && numberOrNull(object["flowLpm"], result.flowLpm);
}

bool decodeEquipment(JsonObjectConst object, Equipment& result) {
    if (!object["pump"].is<bool>() || !object["irrigation"].is<bool>()
        || !object["ventilation"].is<bool>() || !object["lighting"].is<bool>()) {
        return false;
    }
    result = {object["pump"].as<bool>(), object["irrigation"].as<bool>(),
        object["ventilation"].as<bool>(), object["lighting"].as<bool>()};
    return true;
}

bool decodeThresholds(JsonVariantConst value, Thresholds& result) {
    if (!value.isNull() && !value.is<JsonObjectConst>()) {
        return false;
    }
    return optionalThreshold(value["soilOn"], result.soilOn)
        && optionalThreshold(value["soilOff"], result.soilOff)
        && optionalThreshold(value["heatOn"], result.heatOn)
        && optionalThreshold(value["humidityOn"], result.humidityOn)
        && optionalThreshold(value["fireTempOn"], result.fireTempOn)
        && optionalThreshold(value["tankMin"], result.tankMin)
        && validThresholds(result);
}

bool validRun(const char* run) {
    if (!run || !*run || std::strlen(run) >= RunCapacity) {
        return false;
    }
    for (const char* character = run; *character; ++character) {
        const char c = *character;
        if (!(c >= '0' && c <= '9') && !(c >= 'A' && c <= 'Z')
            && !(c >= 'a' && c <= 'z') && c != '-' && c != '_') {
            return false;
        }
    }
    return true;
}

}  // namespace

bool knownController(const char* controller) {
    return std::strcmp(controller, "field-east") == 0
        || std::strcmp(controller, "field-west") == 0
        || std::strcmp(controller, "field-barn") == 0
        || isGreenhouseController(controller);
}

bool isGreenhouseController(const char* controller) {
    return std::strcmp(controller, "greenhouse") == 0
        || std::strcmp(controller, "greenhouse-nursery") == 0;
}

bool decodeSample(const char* payload, size_t length, const char* controller, Sample& result) {
    JsonDocument document;
    if (length > MaxSamplePayload
        || deserializeJson(document, payload, length, DeserializationOption::NestingLimit(5))
        || !document["v"].is<int>() || document["v"].as<int>() != 1
        || std::strcmp(document["controller"] | "", controller) != 0
        || !document["seq"].is<uint32_t>()) {
        return false;
    }
    Sample sample;
    sample.sequence = document["seq"].as<uint32_t>();
    const char* run = document["run"].as<const char*>();
    if (sample.sequence == 0 || !validRun(run)
        || !decodeSensors(document["sensor"].as<JsonObjectConst>(), sample.sensors)
        || !decodeEquipment(document["equipment"].as<JsonObjectConst>(), sample.equipment)
        || !decodeThresholds(document["thresholds"], sample.thresholds)) {
        return false;
    }
    std::memcpy(sample.run, run, std::strlen(run) + 1);
    result = sample;
    return true;
}

bool SequenceTracker::accept(const Sample& sample, bool& runChanged) {
    if (std::strcmp(sample.run, currentRun_) == 0) {
        if (sample.sequence <= sequence_) {
            return false;
        }
        runChanged = false;
    } else {
        for (const auto& previousRun : previousRuns_) {
            if (std::strcmp(previousRun, sample.run) == 0) {
                return false;
            }
        }
        std::memcpy(previousRuns_[nextPreviousIndex_], currentRun_, RunCapacity);
        nextPreviousIndex_ = (nextPreviousIndex_ + 1) % 4;
        std::memcpy(currentRun_, sample.run, RunCapacity);
        runChanged = true;
    }
    sequence_ = sample.sequence;
    return true;
}

size_t encodeStatus(char* buffer, const char* controller, const char* state, bool online) {
    JsonDocument status;
    status["v"] = 1;
    status["controller"] = controller;
    status["online"] = online;
    status["state"] = state;
    return serializeJson(status, buffer, StatusCapacity);
}

size_t encodeDecision(char* buffer, const char* controller, const Decision& decision, const char* run, uint32_t sequence) {
    JsonDocument document;
    document["v"] = 1;
    document["controller"] = controller;
    document["run"] = run;
    document["seq"] = sequence;
    JsonObject actuators = document["actuators"].to<JsonObject>();
    actuators["irrigation"] = decision.actuators.irrigation;
    actuators["ventilation"] = decision.actuators.ventilation;
    actuators["lighting"] = decision.actuators.lighting;
    document["reason"] = decision.reason;
    JsonArray warnings = document["warnings"].to<JsonArray>();
    for (size_t index = 0; index < decision.warningCount; ++index) {
        warnings.add(decision.warnings[index]);
    }
    return serializeJson(document, buffer, DecisionCapacity);
}

}  // namespace smartfarm

namespace smartfarm {

// The three bench dials emulate one NPK probe. Pins 13 and 14 share ADC2
// with Wi-Fi, so use these inputs only in the offline demonstration.
inline void readNpkBench(Sensors& sensor) {
    constexpr float mgKgPerStep = 200.0f / 4095.0f;
    sensor.nitrogenMgKg = analogRead(36) * mgKgPerStep;
    sensor.phosphorusMgKg = analogRead(14) * mgKgPerStep;
    sensor.potassiumMgKg = analogRead(13) * mgKgPerStep;
}

inline void printNpk(const Sensors& sensor) {
    Serial.print("NPK (mg/kg) | N ");
    if (std::isfinite(sensor.nitrogenMgKg)) Serial.print(sensor.nitrogenMgKg, 1);
    else Serial.print("--");
    Serial.print(" | P ");
    if (std::isfinite(sensor.phosphorusMgKg)) Serial.print(sensor.phosphorusMgKg, 1);
    else Serial.print("--");
    Serial.print(" | K ");
    if (std::isfinite(sensor.potassiumMgKg)) Serial.println(sensor.potassiumMgKg, 1);
    else Serial.println("--");
}

}  // namespace smartfarm

// Google Trust Services Root R1/R4 and Let's Encrypt ISRG Root X1/X2.
// https://pki.goog/repository/
// https://letsencrypt.org/certificates/
constexpr char SmartFarmGatewayRoots[] = R"CERT(
-----BEGIN CERTIFICATE-----
MIIFVzCCAz+gAwIBAgINAgPlk28xsBNJiGuiFzANBgkqhkiG9w0BAQwFADBHMQsw
CQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEU
MBIGA1UEAxMLR1RTIFJvb3QgUjEwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAw
MDAwWjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZp
Y2VzIExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjEwggIiMA0GCSqGSIb3DQEBAQUA
A4ICDwAwggIKAoICAQC2EQKLHuOhd5s73L+UPreVp0A8of2C+X0yBoJx9vaMf/vo
27xqLpeXo4xL+Sv2sfnOhB2x+cWX3u+58qPpvBKJXqeqUqv4IyfLpLGcY9vXmX7w
Cl7raKb0xlpHDU0QM+NOsROjyBhsS+z8CZDfnWQpJSMHobTSPS5g4M/SCYe7zUjw
TcLCeoiKu7rPWRnWr4+wB7CeMfGCwcDfLqZtbBkOtdh+JhpFAz2weaSUKK0Pfybl
qAj+lug8aJRT7oM6iCsVlgmy4HqMLnXWnOunVmSPlk9orj2XwoSPwLxAwAtcvfaH
szVsrBhQf4TgTM2S0yDpM7xSma8ytSmzJSq0SPly4cpk9+aCEI3oncKKiPo4Zor8
Y/kB+Xj9e1x3+naH+uzfsQ55lVe0vSbv1gHR6xYKu44LtcXFilWr06zqkUspzBmk
MiVOKvFlRNACzqrOSbTqn3yDsEB750Orp2yjj32JgfpMpf/VjsPOS+C12LOORc92
wO1AK/1TD7Cn1TsNsYqiA94xrcx36m97PtbfkSIS5r762DL8EGMUUXLeXdYWk70p
aDPvOmbsB4om3xPXV2V4J95eSRQAogB/mqghtqmxlbCluQ0WEdrHbEg8QOB+DVrN
VjzRlwW5y0vtOUucxD/SVRNuJLDWcfr0wbrM7Rv1/oFB2ACYPTrIrnqYNxgFlQID
AQABo0IwQDAOBgNVHQ8BAf8EBAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4E
FgQU5K8rJnEaK0gnhS9SZizv8IkTcT4wDQYJKoZIhvcNAQEMBQADggIBAJ+qQibb
C5u+/x6Wki4+omVKapi6Ist9wTrYggoGxval3sBOh2Z5ofmmWJyq+bXmYOfg6LEe
QkEzCzc9zolwFcq1JKjPa7XSQCGYzyI0zzvFIoTgxQ6KfF2I5DUkzps+GlQebtuy
h6f88/qBVRRiClmpIgUxPoLW7ttXNLwzldMXG+gnoot7TiYaelpkttGsN/H9oPM4
7HLwEXWdyzRSjeZ2axfG34arJ45JK3VmgRAhpuo+9K4l/3wV3s6MJT/KYnAK9y8J
ZgfIPxz88NtFMN9iiMG1D53Dn0reWVlHxYciNuaCp+0KueIHoI17eko8cdLiA6Ef
MgfdG+RCzgwARWGAtQsgWSl4vflVy2PFPEz0tv/bal8xa5meLMFrUKTX5hgUvYU/
Z6tGn6D/Qqc6f1zLXbBwHSs09dR2CQzreExZBfMzQsNhFRAbd03OIozUhfJFfbdT
6u9AWpQKXCBfTkBdYiJ23//OYb2MI3jSNwLgjt7RETeJ9r/tSQdirpLsQBqvFAnZ
0E6yove+7u7Y/9waLd64NnHi/Hm3lCXRSHNboTXns5lndcEZOitHTtNCjv0xyBZm
2tIMPNuzjsmhDYAPexZ3FL//2wmUspO8IFgV6dtxQ/PeEMMA3KgqlbbC1j+Qa3bb
bP6MvPJwNQzcmRk13NfIRmPVNnGuV/u3gm3c
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD
VQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIG
A1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAwMDAw
WjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2Vz
IExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQAIgNi
AATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzuhXyi
QHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/lxKvR
HYqjQjBAMA4GA1UdDwEB/wQEAwIBhjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQW
BBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNpADBmAjEA6ED/g94D
9J+uHXqnLrmvT/aDHQ4thQEd0dlq7A/Cr8deVl5c1RxYIigL9zC2L7F8AjEA8GE8
p/SgguMh1YQdc4acLa/KNJvxn7kjNuK8YAOdgLOaVsjh4rsUecrNIdSUtUlD
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu
ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY
MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc
h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+
0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U
A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW
T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH
B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC
B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv
KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn
OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn
jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw
qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI
rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV
HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq
hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL
ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ
3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK
NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5
ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur
TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC
jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVc
oyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq
4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPA
mRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57d
emyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIICGzCCAaGgAwIBAgIQQdKd0XLq7qeAwSxs6S+HUjAKBggqhkjOPQQDAzBPMQsw
CQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJuZXQgU2VjdXJpdHkgUmVzZWFyY2gg
R3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBYMjAeFw0yMDA5MDQwMDAwMDBaFw00
MDA5MTcxNjAwMDBaME8xCzAJBgNVBAYTAlVTMSkwJwYDVQQKEyBJbnRlcm5ldCBT
ZWN1cml0eSBSZXNlYXJjaCBHcm91cDEVMBMGA1UEAxMMSVNSRyBSb290IFgyMHYw
EAYHKoZIzj0CAQYFK4EEACIDYgAEzZvVn4CDCuwJSvMWSj5cz3es3mcFDR0HttwW
+1qLFNvicWDEukWVEYmO6gbf9yoWHKS5xcUy4APgHoIYOIvXRdgKam7mAHf7AlF9
ItgKbppbd9/w+kHsOdx1ymgHDB/qo0IwQDAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0T
AQH/BAUwAwEB/zAdBgNVHQ4EFgQUfEKWrt5LSDv6kviejM9ti6lyN5UwCgYIKoZI
zj0EAwMDaAAwZQIwe3lORlCEwkSHRhtFcP9Ymd70/aTSVaYgLXTWNLxBo1BfASdW
tL4ndQavEi51mI38AjEAi/V3bNTIZargCyzuFJ0nN6T5U6VR5CmD1/iQMVtCnwr1
/q4AaOeMSQ+2b1tbFfLn
-----END CERTIFICATE-----
)CERT";

// The browser demonstration runs local bench inputs or real Unreal telemetry.
#include <DHT.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <MQTTPubSubClient.h>
#include <esp_random.h>
#include <time.h>
#include <cstring>

namespace {
constexpr int SoilA = 34;
constexpr int SoilB = 35;
constexpr int Daylight = 32;
constexpr int Rain = 33;
constexpr int Reservoir = 39;
constexpr int Mode = 18;
constexpr int Water = 25;
constexpr int Fan = 26;
constexpr int Lamps = 27;
constexpr int Warning = 19;
constexpr uint32_t BenchSampleMs = 2100;
constexpr uint32_t ReconnectMs = 2500;
constexpr size_t TokenLength = 48;
constexpr char ControllerId[] = "field-east";
constexpr char Username[] = "browser-east";
constexpr char SampleTopic[] = "farm/east-field/sample";
constexpr char DecisionTopic[] = "farm/east-field/browser/decision";
constexpr char StatusTopic[] = "farm/east-field/browser/status";
constexpr char OfflineStatus[] = R"({"v":1,"controller":"field-east","online":false,"state":"offline","source":"wokwi-esp32-browser"})";

DHT climate(4, DHT22);
smartfarm::Controller controller;
smartfarm::SequenceTracker sequenceTracker;
WebSocketsClient socket;
MQTTPubSub::PubSubClient<1536> mqtt;
String gatewayHost;
String token;
char clientId[40];
char serialLine[200];
char queuedSample[smartfarm::MaxSamplePayload];
size_t serialLength = 0;
size_t queuedLength = 0;
uint32_t lastBenchSample = 0;
uint32_t lastMqttAttempt = 0;
bool serialOverflow = false;
bool liveMode = false;
bool socketStarted = false;
bool receivedSample = false;

float percent(int pin) {
    return analogRead(pin) * (100.0f / 4095.0f);
}

void setOutputs(const smartfarm::Actuators& outputs, bool alert) {
    digitalWrite(Water, outputs.irrigation);
    digitalWrite(Fan, outputs.ventilation);
    digitalWrite(Lamps, outputs.lighting);
    digitalWrite(Warning, alert);
}

bool publishStatus(const char* state) {
    JsonDocument status;
    status["v"] = 1;
    status["controller"] = ControllerId;
    status["online"] = true;
    status["state"] = state;
    status["source"] = "wokwi-esp32-browser";
    char message[smartfarm::StatusCapacity];
    const size_t length = serializeJson(status, message, sizeof(message));
    return mqtt.publish(StatusTopic, reinterpret_cast<uint8_t*>(message), length, true, 1);
}

void stopLive() {
    if (socketStarted && mqtt.isConnected()) {
        mqtt.publish(StatusTopic, OfflineStatus, true, 1);
        mqtt.disconnect();
    }
    if (socketStarted) {
        socket.disconnect();
        socket.setExtraHeaders("");
    }
    WiFi.disconnect(true);
    liveMode = false;
    socketStarted = false;
    receivedSample = false;
    queuedLength = 0;
    gatewayHost = "";
    token = "";
    controller = smartfarm::Controller{};
    sequenceTracker = smartfarm::SequenceTracker{};
    setOutputs({}, false);
}

bool validGatewayHost(const String& host) {
    if (host.length() > 125 || host.indexOf('.') < 1 || !isalnum(host[0]) || !isalnum(host[host.length() - 1])) {
        return false;
    }
    for (size_t index = 0; index < host.length(); ++index) {
        const auto character = static_cast<unsigned char>(host[index]);
        if (!isalnum(character) && character != '.' && character != '-') return false;
    }
    return true;
}

void printCommands() {
    Serial.println("Bench mode: use the simulated sensors and LEDs.");
    Serial.println("For Unreal East field, send: connect <public-hostname> <controller-code>");
    Serial.println("Send disconnect to return to bench mode.");
}

void runSerialCommand(const char* commandText) {
    String command(commandText);
    command.trim();
    if (command == "disconnect") {
        if (liveMode) stopLive();
        printCommands();
        return;
    }
    if (!command.startsWith("connect ")) {
        printCommands();
        return;
    }
    const int separator = command.indexOf(' ', 8);
    const String host = separator > 8 ? command.substring(8, separator) : "";
    const String code = separator > 8 ? command.substring(separator + 1) : "";
    bool validCode = code.length() == TokenLength;
    for (size_t index = 0; index < code.length(); ++index) {
        validCode &= isxdigit(static_cast<unsigned char>(code[index])) != 0;
    }
    if (!validGatewayHost(host) || !validCode) {
        Serial.println("Enter a hostname without https://, followed by the 48-character controller code.");
        return;
    }
    if (liveMode) stopLive();
    controller = smartfarm::Controller{};
    setOutputs({}, false);
    gatewayHost = host;
    token = code;
    liveMode = true;
    lastMqttAttempt = millis() - ReconnectMs;
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin("Wokwi-GUEST", "", 6);
    configTime(0, 0, "time.cloudflare.com", "pool.ntp.org");
    Serial.println("Connecting over TLS. Waiting for Wi-Fi and certificate time.");
}

void serviceSerial() {
    while (Serial.available()) {
        const char next = static_cast<char>(Serial.read());
        if (next == '\n' || next == '\r') {
            if (!serialOverflow && serialLength != 0) {
                serialLine[serialLength] = '\0';
                runSerialCommand(serialLine);
                memset(serialLine, 0, serialLength);
            }
            serialLength = 0;
            serialOverflow = false;
        } else if (!serialOverflow) {
            if (serialLength + 1 < sizeof(serialLine)) serialLine[serialLength++] = next;
            else serialOverflow = true;
        }
    }
}

void queueSample(const char* payload, size_t length) {
    if (!length || length > sizeof(queuedSample)) return;
    memcpy(queuedSample, payload, length);
    queuedLength = length;
}

void processLiveSample(uint32_t now) {
    const size_t length = queuedLength;
    queuedLength = 0;
    smartfarm::Sample sample;
    bool runChanged = false;
    if (!smartfarm::decodeSample(queuedSample, length, ControllerId, sample) || !sequenceTracker.accept(sample, runChanged)) return;

    if (runChanged) controller.applyFailsafe(false, now);
    const auto decision = controller.update(sample.sensors, sample.equipment, sample.thresholds, false, now);
    if (!receivedSample && !publishStatus("ready")) return;

    char message[smartfarm::DecisionCapacity];
    const auto size = smartfarm::encodeDecision(message, ControllerId, decision, sample.run, sample.sequence);
    if (!mqtt.publish(DecisionTopic, reinterpret_cast<uint8_t*>(message), size, false, 1)) return;
    receivedSample = true;
    setOutputs(decision.actuators, decision.warningCount > 0);
    Serial.printf("Unreal East field [%lu] | Water %s | %s\n", static_cast<unsigned long>(sample.sequence),
        decision.actuators.irrigation ? "on" : "off", decision.reason);
    smartfarm::printNpk(sample.sensors);
}

void serviceLive(uint32_t now) {
    const bool wifiReady = WiFi.status() == WL_CONNECTED;
    if (wifiReady && !socketStarted && time(nullptr) >= 1700000000) {
        socket.beginSslWithCA(gatewayHost.c_str(), 443, "/mqtt", SmartFarmGatewayRoots, "mqtt");
        // WebSocketsClient adds the trailing CRLF itself.
        socket.setExtraHeaders((String("Authorization: Bearer ") + token).c_str());
        socket.setReconnectInterval(ReconnectMs);
        mqtt.begin(socket);
        mqtt.setOptions(6, true, 2500);
        mqtt.setWill(StatusTopic, OfflineStatus, true, 1);
        socketStarted = true;
        Serial.println("Wi-Fi and clock ready. Connecting to Mosquitto.");
    }

    if (wifiReady && socketStarted) {
        if (mqtt.isConnected()) mqtt.update();
        else socket.loop();
        if (socket.isConnected() && !mqtt.isConnected() && now - lastMqttAttempt >= ReconnectMs) {
            lastMqttAttempt = now;
            receivedSample = false;
            if (mqtt.connect(clientId, Username, token) && mqtt.subscribe(SampleTopic, 1, queueSample) && publishStatus("waiting")) {
                Serial.println("Mosquitto connected. Waiting for Unreal East field.");
            } else if (mqtt.isConnected()) {
                mqtt.disconnect();
            } else {
                Serial.println("Mosquitto connection unsuccessful. Check the endpoint and controller code.");
            }
        }
    }

    now = millis();
    const bool connected = wifiReady && socketStarted && mqtt.isConnected();
    if (!connected) queuedLength = 0;
    if (controller.applyFailsafe(connected, now)) {
        setOutputs(controller.outputs(), true);
        receivedSample = false;
        if (connected) publishStatus("stale");
    }
    if (connected && queuedLength) processLiveSample(now);
}

void serviceBench(uint32_t now) {
    if (now - lastBenchSample < BenchSampleMs) return;
    lastBenchSample = now;
    const bool greenhouse = digitalRead(Mode) == HIGH;
    smartfarm::Sensors sensor;
    sensor.soilA = percent(SoilA);
    sensor.soilB = percent(SoilB);
    sensor.temperatureC = climate.readTemperature();
    if (greenhouse) sensor.humidityPct = climate.readHumidity();
    else sensor.rainMmH = percent(Rain) * 0.15f;
    sensor.sunPct = 100.0f - percent(Daylight);
    sensor.tankPct = percent(Reservoir);
    sensor.flowLpm = controller.outputs().irrigation ? 4.0f : 0.0f;
    smartfarm::readNpkBench(sensor);
    const auto decision = controller.update(sensor, {true, true, true, true}, {}, greenhouse, now);
    setOutputs(decision.actuators, decision.warningCount > 0);
    Serial.printf("%s bench | soil A/B %.0f/%.0f%% | air %.1f C | ",
        greenhouse ? "Greenhouse" : "Field", sensor.soilA, sensor.soilB, sensor.temperatureC);
    if (greenhouse) Serial.printf("humidity %.0f%% | ", sensor.humidityPct);
    else Serial.printf("rain %.1f mm/h | ", sensor.rainMmH);
    Serial.printf("daylight %.0f%% | tank %.0f%%\n", sensor.sunPct, sensor.tankPct);
    smartfarm::printNpk(sensor);
    Serial.printf("Water %s | Fan %s | Lamps %s | Decision %s\n", decision.actuators.irrigation ? "on" : "off",
        decision.actuators.ventilation ? "on" : "off", decision.actuators.lighting ? "on" : "off", decision.reason);
    for (size_t i = 0; i < decision.warningCount; ++i) Serial.println(decision.warnings[i]);
}
}

void setup() {
    Serial.begin(115200);
    snprintf(clientId, sizeof(clientId), "smartfarm-browser-east-%08lx", static_cast<unsigned long>(esp_random()));
    analogReadResolution(12);
    pinMode(Mode, INPUT_PULLUP);
    for (const auto pin : { Water, Fan, Lamps, Warning }) {
        pinMode(pin, OUTPUT);
        digitalWrite(pin, LOW);
    }
    climate.begin();
    printCommands();
}

void loop() {
    serviceSerial();
    const uint32_t now = millis();
    if (liveMode) serviceLive(now);
    else serviceBench(now);
    delay(5);
}
