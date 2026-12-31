#include <Arduino.h>
#include <DHT.h>
#include <MQTT.h>
#include <WiFi.h>
#include <string_view>

#include "Decision.h"
#include "NpkBench.h"
#include "Profile.h"
#include "Wire.h"

namespace {

constexpr uint8_t SoilAPin = 34;
constexpr uint8_t SoilBPin = 35;
constexpr uint8_t SunPin = 32;
constexpr uint8_t RainPin = 33;
constexpr uint8_t TankPin = 39;
constexpr uint8_t DhtPin = 4;
constexpr uint8_t IrrigationPin = 25;
constexpr uint8_t VentilationPin = 26;
constexpr uint8_t LightingPin = 27;
constexpr uint32_t CircuitSampleMs = 2100;
constexpr uint32_t ReconnectMs = 2500;

constexpr char ControllerId[] = FARM_CONTROLLER;

constexpr const char* mqttTopicRoot(std::string_view id) {
    if (id == "field-east") return "farm/east-field";
    if (id == "field-west") return "farm/west-field";
    if (id == "field-barn") return "farm/barn-field";
    if (id == "greenhouse") return "farm/main-house";
    if (id == "greenhouse-nursery") return "farm/nursery";
    return nullptr;
}

const bool Greenhouse = smartfarm::isGreenhouseController(ControllerId);
DHT air(DhtPin, DHT22);
WiFiClient network;
MQTTClient mqtt(1536);
smartfarm::Controller controller;
char sampleTopic[64];
char decisionTopic[64];
char statusTopic[64];
char offlineStatus[smartfarm::StatusCapacity];
char pendingMqtt[smartfarm::MaxSamplePayload];
size_t pendingMqttLength = 0;
char serialLine[smartfarm::MaxSamplePayload];
size_t serialLength = 0;
bool serialOverflow = false;
smartfarm::SequenceTracker sequenceTracker;
uint32_t circuitSequence = 0;
uint32_t lastCircuitSample = 0;
uint32_t lastReconnect = 0;
bool awaitingSample = true;

void setOutputs(const smartfarm::Actuators& outputs) {
    digitalWrite(IrrigationPin, outputs.irrigation ? HIGH : LOW);
    digitalWrite(VentilationPin, outputs.ventilation ? HIGH : LOW);
    digitalWrite(LightingPin, outputs.lighting ? HIGH : LOW);
}

void reportStatus(const char* state) {
    char message[smartfarm::StatusCapacity];
    const size_t length = smartfarm::encodeStatus(message, ControllerId, state, true);
    Serial.println(message);
    if (FARM_MODE == 1 && mqtt.connected()) {
        mqtt.publish(statusTopic, message, static_cast<int>(length), true, 1);
    }
}

void reportDecision(const smartfarm::Decision& decision, const char* run, uint32_t sequence) {
    char output[smartfarm::DecisionCapacity];
    const size_t length = smartfarm::encodeDecision(output, ControllerId, decision, run, sequence);
    Serial.println(output);
    if (FARM_MODE == 1 && mqtt.connected()) {
        mqtt.publish(decisionTopic, output, static_cast<int>(length), false, 1);
    }
}

void processSample(const char* payload, size_t length) {
    smartfarm::Sample sample;
    bool runChanged = false;
    if (!smartfarm::decodeSample(payload, length, ControllerId, sample)
        || !sequenceTracker.accept(sample, runChanged)) {
        return;
    }
    if (runChanged) {
        controller.applyFailsafe(false, millis());
    }
    const auto decision = controller.update(sample.sensors, sample.equipment, sample.thresholds, Greenhouse, millis());
    setOutputs(decision.actuators);
    if (awaitingSample) {
        awaitingSample = false;
        reportStatus("ready");
    }
    reportDecision(decision, sample.run, sample.sequence);
}

void queueMqttSample(MQTTClient*, char topic[], char bytes[], int length) {
    if (strcmp(topic, sampleTopic) == 0 && length > 0 && static_cast<size_t>(length) <= sizeof(pendingMqtt)) {
        memcpy(pendingMqtt, bytes, static_cast<size_t>(length));
        pendingMqttLength = static_cast<size_t>(length);
    }
}

void serviceMqtt(uint32_t now) {
    if (mqtt.connected()) {
        mqtt.loop();
        if (mqtt.connected() && pendingMqttLength > 0) {
            const size_t length = pendingMqttLength;
            pendingMqttLength = 0;
            processSample(pendingMqtt, length);
        }
        return;
    }

    pendingMqttLength = 0;
    if (WiFi.status() != WL_CONNECTED || now - lastReconnect < ReconnectMs) {
        return;
    }
    lastReconnect = now;
    if (mqtt.connect(ControllerId, FARM_MQTT_USERNAME, FARM_MQTT_PASSWORD)) {
        if (mqtt.subscribe(sampleTopic, 1)) {
            reportStatus("waiting");
        } else {
            mqtt.disconnect();
        }
    }
}

void serviceSerial() {
    while (Serial.available()) {
        const char next = static_cast<char>(Serial.read());
        if (next == '\n') {
            if (!serialOverflow && serialLength > 0) {
                constexpr char DisconnectMessage[] = "@disconnect";
                if (serialLength == sizeof(DisconnectMessage) - 1
                    && memcmp(serialLine, DisconnectMessage, serialLength) == 0) {
                    if (controller.applyFailsafe(false, millis())) {
                        setOutputs(controller.outputs());
                        awaitingSample = true;
                        reportStatus("stale");
                    }
                } else {
                    processSample(serialLine, serialLength);
                }
            }
            serialLength = 0;
            serialOverflow = false;
        } else if (next != '\r' && !serialOverflow) {
            if (serialLength < sizeof(serialLine)) {
                serialLine[serialLength++] = next;
            } else {
                serialOverflow = true;
            }
        }
    }
}

float analogPercent(uint8_t pin) {
    return analogRead(pin) * (100.0f / 4095.0f);
}

void sampleCircuit(uint32_t now) {
    if (now - lastCircuitSample < CircuitSampleMs) {
        return;
    }
    lastCircuitSample = now;
    smartfarm::Sensors sensors;
    sensors.soilA = analogPercent(SoilAPin);
    sensors.soilB = analogPercent(SoilBPin);
    sensors.temperatureC = air.readTemperature();
    sensors.humidityPct = air.readHumidity();
    sensors.sunPct = analogPercent(SunPin);
    sensors.rainMmH = analogPercent(RainPin) * 0.15f;
    sensors.tankPct = analogPercent(TankPin);
    sensors.flowLpm = controller.outputs().irrigation ? 4.0f : 0.0f;
    smartfarm::readNpkBench(sensors);
    smartfarm::printNpk(sensors);
    const auto decision = controller.update(sensors, {true, true, true, true}, {}, Greenhouse, now);
    setOutputs(decision.actuators);
    reportDecision(decision, "standalone", ++circuitSequence);
}

}  // namespace

void setup() {
    Serial.begin(115200);
    pinMode(IrrigationPin, OUTPUT);
    pinMode(VentilationPin, OUTPUT);
    pinMode(LightingPin, OUTPUT);
    setOutputs({});
    if (FARM_MODE == 0) {
        analogReadResolution(12);
        air.begin();
        reportStatus("standalone");
    } else if (FARM_MODE == 1) {
        WiFi.mode(WIFI_STA);
        WiFi.setAutoReconnect(true);
        WiFi.begin(FARM_WIFI_SSID, FARM_WIFI_PASSWORD);
        network.setConnectionTimeout(700);
        constexpr auto root = mqttTopicRoot(ControllerId);
        static_assert(root != nullptr, "Missing MQTT topic for FARM_CONTROLLER");
        snprintf(sampleTopic, sizeof(sampleTopic), "%s/sample", root);
        snprintf(decisionTopic, sizeof(decisionTopic), "%s/decision", root);
        snprintf(statusTopic, sizeof(statusTopic), "%s/status", root);
        smartfarm::encodeStatus(offlineStatus, ControllerId, "offline", false);
        mqtt.begin(FARM_MQTT_HOST, FARM_MQTT_PORT, network);
        mqtt.setOptions(4, true, 700);
        mqtt.setWill(statusTopic, offlineStatus, true, 1);
        mqtt.onMessageAdvanced(queueMqttSample);
    } else {
        reportStatus("waiting");
    }
}

void loop() {
    const uint32_t now = millis();
    if (FARM_MODE == 0) {
        sampleCircuit(now);
    } else {
        const bool connected = FARM_MODE == 2 || (WiFi.status() == WL_CONNECTED && mqtt.connected());
        if (controller.applyFailsafe(connected, now)) {
            setOutputs(controller.outputs());
            awaitingSample = true;
            reportStatus("stale");
        }
        if (FARM_MODE == 1) {
            serviceMqtt(now);
        } else {
            serviceSerial();
        }
    }
    delay(5);
}
