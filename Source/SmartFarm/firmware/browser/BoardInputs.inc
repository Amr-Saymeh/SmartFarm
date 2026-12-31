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
