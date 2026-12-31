#include "Decision.h"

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
