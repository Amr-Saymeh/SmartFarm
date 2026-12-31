#pragma once

#include <Arduino.h>
#include "Decision.h"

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
