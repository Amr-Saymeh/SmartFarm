#include "Decision.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <iostream>

using namespace smartfarm;

namespace {

void require(bool passed, const char* test) {
    if (!passed) {
        std::cerr << "FAILED " << test << '\n';
        std::exit(1);
    }
    std::cout << "PASS " << test << '\n';
}

bool warns(const Decision& decision, const char* code) {
    return std::any_of(decision.warnings.begin(), decision.warnings.begin() + decision.warningCount,
        [code](const char* warning) { return std::strcmp(warning, code) == 0; });
}

}  // namespace

int main() {
    Controller field;
    Controller greenhouse;
    Equipment equipment{true, true, true, true};
    Thresholds thresholds;
    Sensors sensors;
    sensors.soilA = 55;
    sensors.soilB = 50;
    sensors.temperatureC = 25;
    sensors.humidityPct = 60;
    sensors.sunPct = 70;
    sensors.rainMmH = 0;
    sensors.tankPct = 80;
    sensors.flowLpm = 0;

    auto decide = [&](uint32_t time) { return field.update(sensors, equipment, thresholds, false, time); };
    auto decideIndoor = [&](uint32_t time) { return greenhouse.update(sensors, equipment, thresholds, true, time); };

    auto decision = decide(0);
    require(!decision.actuators.irrigation && !decision.actuators.ventilation
        && !decision.actuators.lighting, "normal sensors leave equipment off");

    sensors.soilA = 20;
    sensors.soilB = 22;
    require(decide(1000).actuators.irrigation, "two dry probes start irrigation");
    sensors.soilA = 35;
    sensors.soilB = 36;
    sensors.flowLpm = 5;
    require(decide(2000).actuators.irrigation, "hysteresis keeps water running inside the threshold band");
    sensors.soilA = 46;
    sensors.soilB = 45;
    require(!decide(3000).actuators.irrigation, "target moisture stops irrigation");

    sensors.soilA = NAN;
    sensors.soilB = 20;
    decision = decide(4000);
    require(decision.actuators.irrigation && warns(decision, "soil_probe_a_fault"),
        "missing probe falls back to its healthy peer");
    sensors.soilA = 60;
    decision = decide(5000);
    require(!decision.actuators.irrigation && warns(decision, "soil_probe_disagreement"),
        "mutually inconsistent probes close irrigation");

    sensors.soilA = 22;
    sensors.rainMmH = 5;
    sensors.temperatureC = 33;
    sensors.humidityPct = 88;
    sensors.sunPct = 12;
    require(!decide(6000).actuators.irrigation, "outdoor rain pauses watering");
    decision = decideIndoor(6000);
    require(decision.actuators.irrigation && decision.actuators.ventilation && decision.actuators.lighting,
        "indoor irrigation stays independent while heat, humidity and darkness drive equipment");
    sensors.temperatureC = 28;
    sensors.humidityPct = 77;
    sensors.sunPct = 28;
    decision = decideIndoor(7000);
    require(decision.actuators.ventilation && decision.actuators.lighting,
        "ventilation and lighting hysteresis prevent rapid toggles");

    sensors.temperatureC = 54.9f;
    sensors.soilA = 55;
    sensors.soilB = 56;
    decision = decide(7000);
    require(!decision.actuators.irrigation && !warns(decision, "fire_confirmed"),
        "temperature below the fire threshold leaves the emergency response inactive");
    sensors.temperatureC = 55;
    decision = decide(8000);
    require(decision.actuators.irrigation && !decision.actuators.lighting && warns(decision, "fire_confirmed"),
        "temperature at the fire threshold takes priority over rainfall and wet soil");
    decision = decideIndoor(8000);
    require(decision.actuators.irrigation && !decision.actuators.ventilation, "fire stops greenhouse ventilation");
    sensors.tankPct = 7;
    decision = decide(9000);
    require(!decision.actuators.irrigation && warns(decision, "tank_low") && warns(decision, "fire_confirmed"),
        "low tank blocks emergency watering and preserves the alarm");
    sensors.tankPct = 80;
    equipment.pump = false;
    decision = decide(10000);
    require(!decision.actuators.irrigation && warns(decision, "irrigation_equipment_fault"),
        "failed pump blocks emergency watering");
    equipment.pump = true;
    require(decide(11000).actuators.irrigation, "water equipment recovery restores emergency response");

    require(!field.applyFailsafe(true, 15999), "outputs last through the five-second freshness window");
    require(field.applyFailsafe(true, 16000) && !field.outputs().irrigation,
        "stale telemetry closes irrigation at five seconds");
    require(decide(17000).actuators.irrigation && field.applyFailsafe(false, 17001) && !field.outputs().irrigation,
        "link loss closes irrigation immediately");

    sensors.temperatureC = 24;
    sensors.rainMmH = 0;
    sensors.soilA = 20;
    sensors.soilB = 18;
    sensors.flowLpm = 0;
    decide(18000);
    decide(19000);
    decide(20000);
    require(warns(decide(21000), "flow_missing_while_watering"),
        "three settled zero-flow samples detect a delivery fault");

    thresholds.soilOn = 80;
    require(!validThresholds(thresholds), "invalid hysteresis thresholds are rejected");
    Controller wrap;
    thresholds.soilOn = 27;
    thresholds.fireTempOn = 34;
    require(!validThresholds(thresholds), "invalid fire temperatures are rejected");
    thresholds.fireTempOn = 55;
    wrap.update(sensors, equipment, thresholds, false, UINT32_MAX - 20);
    require(!wrap.applyFailsafe(true, 10) && wrap.applyFailsafe(true, 5010),
        "freshness works across the ESP32 millisecond counter rollover");
}
