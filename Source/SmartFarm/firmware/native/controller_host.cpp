#include "Decision.h"
#include "Wire.h"

#include <chrono>
#include <cstring>
#include <iostream>
#include <string>

namespace {

uint32_t elapsedMillis() {
    using namespace std::chrono;
    static const auto started = steady_clock::now();
    return static_cast<uint32_t>(duration_cast<milliseconds>(steady_clock::now() - started).count());
}

void status(const char* controller, const char* state) {
    char packet[smartfarm::StatusCapacity];
    smartfarm::encodeStatus(packet, controller, state, true);
    std::cout << packet << std::endl;
}

}  // namespace

int main(int argc, char* argv[]) {
    if (argc != 2 || !smartfarm::knownController(argv[1])) {
        std::cerr << "Use controller_host.exe field-east, field-west, field-barn, greenhouse or greenhouse-nursery.\n";
        return 1;
    }
    const char* id = argv[1];
    const bool greenhouse = smartfarm::isGreenhouseController(id);
    smartfarm::Controller controller;
    smartfarm::SequenceTracker sequenceTracker;
    bool awaitingSample = true;

    status(id, "waiting");
    std::string line;
    while (std::getline(std::cin, line)) {
        const uint32_t now = elapsedMillis();
        if (controller.applyFailsafe(line != "@disconnect", now)) {
            awaitingSample = true;
            status(id, "stale");
        }
        if (line == "@tick" || line == "@disconnect") {
            continue;
        }

        smartfarm::Sample sample;
        bool runChanged = false;
        if (!smartfarm::decodeSample(line.data(), line.size(), id, sample)
            || !sequenceTracker.accept(sample, runChanged)) {
            continue;
        }
        if (runChanged) {
            controller.applyFailsafe(false, now);
        }
        const auto decision = controller.update(sample.sensors, sample.equipment, sample.thresholds, greenhouse, now);
        if (awaitingSample) {
            awaitingSample = false;
            status(id, "ready");
        }
        char packet[smartfarm::DecisionCapacity];
        smartfarm::encodeDecision(packet, id, decision, sample.run, sample.sequence);
        std::cout << packet << std::endl;
    }
}
