#include "Wire.h"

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
