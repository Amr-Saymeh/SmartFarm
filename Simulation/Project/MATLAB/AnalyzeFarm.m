function [summary, readings, probeReadings] = AnalyzeFarm(historyPath, outputFolder, firstUtc)
%ANALYZEFARM Summarize measured Smart Farm gateway history offline.
%   AnalyzeFarm() reads Saved/SmartFarm/Runtime/history and writes charts
%   and CSV tables to Saved/SmartFarm/Analysis. Pass an NDJSON file or
%   directory to select a recording, and an optional output directory.
%   An empty output directory returns the tables without writing files.
%   Pass a scalar datetime as firstUtc to select a demo's recording period.
%   The third output lists individual plots, crops and NPK readings in mg/kg.
%   Older recordings have no plot rows. Missing measurements stay NaN.

projectRoot = fileparts(fileparts(fileparts(mfilename('fullpath'))));
if nargin < 1
    historyPath = fullfile(projectRoot, 'Saved', 'SmartFarm', 'Runtime', 'history');
end
if nargin < 2
    outputFolder = fullfile(projectRoot, 'Saved', 'SmartFarm', 'Analysis');
end

if isfolder(historyPath)
    files = dir(fullfile(historyPath, '*.ndjson'));
    files = fullfile({files.folder}, {files.name});
elseif isfile(historyPath)
    files = {historyPath};
else
    files = {};
end
if isempty(files)
    error('AnalyzeFarm:MissingHistory', 'No NDJSON farm history was found at %s.', historyPath);
end

[readings, skipped] = loadReadings(files);
if nargin >= 3 && ~isempty(firstUtc)
    validateattributes(firstUtc, {'datetime'}, {'scalar'}, mfilename, 'firstUtc');
    if isnat(firstUtc)
        error('AnalyzeFarm:InvalidStart', 'The recording start must be a valid datetime.');
    end
    firstUtc.TimeZone = 'UTC';
    readings = readings(readings.Utc >= firstUtc, :);
end
if isempty(readings)
    error('AnalyzeFarm:EmptyHistory', 'No valid telemetry samples were found in the selected history.');
end
if skipped > 0
    warning('AnalyzeFarm:InvalidRows', 'Skipped %d incomplete or invalid history rows.', skipped);
end

probeReadings = expandProbes(readings);
readings.Probes = [];
summary = summarizeByZone(readings);
if isempty(outputFolder) || strlength(string(outputFolder)) == 0
    return;
end
if ~isfolder(outputFolder)
    mkdir(outputFolder);
end
writetable(summary, fullfile(outputFolder, 'farm-zone-summary.csv'));
writetable(readings, fullfile(outputFolder, 'farm-readings.csv'));
writetable(probeReadings, fullfile(outputFolder, 'farm-probes.csv'));
plotHistory(readings, fullfile(outputFolder, 'farm-history.png'));
disp(summary);
end

function [data, skipped] = loadReadings(files)
template = struct('Utc', NaT(1, 1, 'TimeZone', 'UTC'), 'Controller', "", 'Run', "", ...
    'Sequence', NaN, 'SoilA', NaN, 'SoilB', NaN, 'SoilPct', NaN, 'TemperatureC', NaN, ...
    'HumidityPct', NaN, 'SunPct', NaN, 'RainMmH', NaN, 'TankPct', NaN, ...
    'NitrogenMgKg', NaN, 'PhosphorusMgKg', NaN, 'PotassiumMgKg', NaN, ...
    'FlowLpm', NaN, 'IrrigationOn', NaN, 'VentilationOn', NaN, 'LightingOn', NaN, ...
    'Reason', "", 'Warnings', "", 'EquipmentFault', false);
chunks = cell(numel(files), 1);
probeChunks = cell(numel(files), 1);
skipped = 0;
for fileIndex = 1:numel(files)
    lines = readlines(files{fileIndex}, 'EmptyLineRule', 'skip');
    rows = repmat(template, numel(lines), 1);
    plots = cell(numel(lines), 1);
    valid = false(numel(lines), 1);
    for lineIndex = 1:numel(lines)
        try
            record = jsondecode(lines(lineIndex));
        catch
            continue;
        end
        [row, accepted] = decodeRow(record, template);
        if accepted
            rows(lineIndex) = row;
            probes = fieldOr(record.sample, 'probes', []);
            if isstruct(probes)
                plots{lineIndex} = probes;
            end
            valid(lineIndex) = true;
        end
    end
    chunks{fileIndex} = rows(valid);
    probeChunks{fileIndex} = plots(valid);
    skipped = skipped + nnz(~valid);
end
data = struct2table(vertcat(chunks{:}), 'AsArray', true);
if ~isempty(data)
    data.Probes = vertcat(probeChunks{:});
    data = sortrows(data, {'Utc', 'Sequence'});
    identity = data.Controller + "|" + data.Run + "|" + string(data.Sequence);
    [~, uniqueRows] = unique(identity, 'stable');
    data = sortrows(data(uniqueRows, :), {'Controller', 'Utc', 'Sequence'});
end
end

function [row, accepted] = decodeRow(record, row)
sample = fieldOr(record, 'sample', []);
sensor = fieldOr(sample, 'sensor', []);
at = readingNumber(record, 'at', 0, 253402300799999);
row.Controller = readingText(sample, 'controller');
row.Run = readingText(sample, 'run');
row.Sequence = readingNumber(sample, 'seq', 1, 4294967295);
accepted = readingNumber(sample, 'v', 1, 1) == 1 && isstruct(sensor) && isfinite(at) ...
    && any(row.Controller == ["field-east", "field-west", "field-barn", "greenhouse", "greenhouse-nursery"]) ...
    && strlength(row.Run) > 0 && isfinite(row.Sequence) && mod(row.Sequence, 1) == 0;
if ~accepted
    return;
end

row.Utc = datetime(at / 1000, 'ConvertFrom', 'posixtime', 'TimeZone', 'UTC', ...
    'Format', 'yyyy-MM-dd HH:mm:ss.SSS');
row.SoilA = readingNumber(sensor, 'soilA', 0, 100);
row.SoilB = readingNumber(sensor, 'soilB', 0, 100);
if abs(row.SoilA - row.SoilB) <= 22 || any(isnan([row.SoilA, row.SoilB]))
    row.SoilPct = mean([row.SoilA, row.SoilB], 'omitnan');
end
row.TemperatureC = readingNumber(sensor, 'temperatureC', -40, 150);
greenhouse = any(row.Controller == ["greenhouse", "greenhouse-nursery"]);
if greenhouse
    row.HumidityPct = readingNumber(sensor, 'humidityPct', 0, 100);
    row.SunPct = readingNumber(sensor, 'sunPct', 0, 100);
else
    row.RainMmH = readingNumber(sensor, 'rainMmH', 0, 300);
end
row.TankPct = readingNumber(sensor, 'tankPct', 0, 100);
row.FlowLpm = readingNumber(sensor, 'flowLpm', 0, 1000);
row.NitrogenMgKg = readingNumber(sensor, 'nitrogenMgKg', 0, 500);
row.PhosphorusMgKg = readingNumber(sensor, 'phosphorusMgKg', 0, 500);
row.PotassiumMgKg = readingNumber(sensor, 'potassiumMgKg', 0, 500);

equipment = fieldOr(sample, 'equipment', struct());
parts = {'pump', 'irrigation', 'lighting'};
if greenhouse
    parts{end + 1} = 'ventilation';
end
row.EquipmentFault = any(cellfun(@(part) readingFlag(equipment, part) == 0, parts));

% A history row can carry the last gateway decision. Use only decisions
% that acknowledge this exact controller, gateway run and sample sequence.
decision = fieldOr(record, 'decision', []);
if readingNumber(decision, 'v', 1, 1) ~= 1 || readingText(decision, 'controller') ~= row.Controller ...
        || readingText(decision, 'run') ~= row.Run || readingNumber(decision, 'seq', 1, 4294967295) ~= row.Sequence
    return;
end
actuators = fieldOr(decision, 'actuators', []);
row.IrrigationOn = readingFlag(actuators, 'irrigation');
row.VentilationOn = readingFlag(actuators, 'ventilation');
row.LightingOn = readingFlag(actuators, 'lighting');
row.Reason = readingText(decision, 'reason');
warnings = fieldOr(decision, 'warnings', []);
if iscellstr(warnings) || isstring(warnings)
    if ~isempty(warnings)
        row.Warnings = strjoin(string(warnings), ' | ');
    end
end
end

function plots = expandProbes(data)
% Expand only after filtering and deduplicating the parent samples.
counts = cellfun(@numel, data.Probes);
plots = data(repelem((1:height(data))', counts), {'Utc', 'Controller', 'Run', 'Sequence'});
n = height(plots);
plots.Probe = strings(n, 1);
plots.Crop = strings(n, 1);
plots.State = strings(n, 1);
plots.GrowthPct = NaN(n, 1);
plots.HealthPct = NaN(n, 1);
plots.NitrogenMgKg = NaN(n, 1);
plots.PhosphorusMgKg = NaN(n, 1);
plots.PotassiumMgKg = NaN(n, 1);
row = 0;
for i = 1:height(data)
    for j = 1:counts(i)
        probe = data.Probes{i}(j);
        row = row + 1;
        plots.Probe(row) = readingText(probe, 'id');
        plots.Crop(row) = readingText(probe, 'crop');
        plots.State(row) = readingText(probe, 'state');
        plots.GrowthPct(row) = readingNumber(probe, 'growthPct', 0, 100);
        plots.HealthPct(row) = readingNumber(probe, 'healthPct', 0, 100);
        plots.NitrogenMgKg(row) = readingNumber(probe, 'nitrogenMgKg', 0, 500);
        plots.PhosphorusMgKg(row) = readingNumber(probe, 'phosphorusMgKg', 0, 500);
        plots.PotassiumMgKg(row) = readingNumber(probe, 'potassiumMgKg', 0, 500);
    end
end
end

function summary = summarizeByZone(data)
zones = unique(data.Controller, 'stable');
metrics = NaN(numel(zones), 17);
for i = 1:numel(zones)
    zone = data(data.Controller == zones(i), :);
    intervals = seconds(diff(zone.Utc));
    sameRun = zone.Run(1:end-1) == zone.Run(2:end);
    observed = intervals > 0 & intervals <= 6 & sameRun;
    flow = zone.FlowLpm(1:end-1);
    flowSeen = observed & isfinite(flow);
    irrigating = zone.IrrigationOn == 1;
    stateSeen = observed & isfinite(zone.IrrigationOn(1:end-1));
    ongoing = [false; observed & irrigating(1:end-1)];

    metrics(i, 1:10) = [height(zone), mean(zone.SoilPct, 'omitnan'), mean(zone.TemperatureC, 'omitnan'), ...
        minimumOrNaN(zone.TankPct), 100 * mean(isfinite(zone.SoilA)), 100 * mean(isfinite(zone.SoilB)), ...
        100 * mean(isfinite(zone.IrrigationOn)), sum(intervals(~observed)), ...
        nnz(zone.EquipmentFault), nnz(contains(zone.Warnings, 'flow_missing_while_watering'))];
    if any(flowSeen)
        metrics(i, 11) = sum(flow(flowSeen) .* intervals(flowSeen)) / 60;
        metrics(i, 12) = sum(intervals(flowSeen));
    end
    if any(stateSeen)
        metrics(i, 13) = sum(intervals(stateSeen & irrigating(1:end-1))) / 60;
    end
    if any(isfinite(zone.IrrigationOn))
        metrics(i, 14) = nnz(irrigating & ~ongoing);
    end
    metrics(i, 15:17) = mean([zone.NitrogenMgKg, zone.PhosphorusMgKg, zone.PotassiumMgKg], 1, 'omitnan');
end
summary = addvars(array2table(metrics, 'VariableNames', { ...
    'Samples', 'MeanSoilPct', 'MeanTemperatureC', 'MinimumTankPct', 'ProbeAAvailablePct', ...
    'ProbeBAvailablePct', 'MatchedDecisionPct', 'UnobservedSeconds', 'EquipmentFaultSamples', ...
    'FlowFaultSamples', 'EstimatedWaterLitres', 'FlowObservedSeconds', ...
    'ObservedIrrigationMinutes', 'ObservedIrrigationSpells', 'MeanNitrogenMgKg', ...
    'MeanPhosphorusMgKg', 'MeanPotassiumMgKg'}), zones, 'Before', 1, 'NewVariableNames', 'Controller');
end

function plotHistory(data, figurePath)
fig = figure('Visible', 'off', 'Color', 'white', 'Position', [100 100 1000 720]);
cleanup = onCleanup(@() close(fig)); %#ok<NASGU>
metrics = {'SoilPct', 'TemperatureC', 'FlowLpm'};
labels = {'Soil moisture (%)', 'Temperature (°C)', 'Water flow (L/min)'};
if any(isfinite([data.NitrogenMgKg, data.PhosphorusMgKg, data.PotassiumMgKg]), 'all')
    metrics = [metrics, {'NitrogenMgKg', 'PhosphorusMgKg', 'PotassiumMgKg'}];
    labels = [labels, {'Nitrogen (mg/kg)', 'Phosphorus (mg/kg)', 'Potassium (mg/kg)'}];
end
layout = tiledlayout(fig, 3, numel(metrics) / 3, 'TileSpacing', 'compact');
zones = unique(data.Controller, 'stable');
colors = [0.16 0.36 0.19; 0.66 0.28 0.15; 0.18 0.39 0.57; 0.45 0.28 0.61; 0.76 0.54 0.08];
for metric = 1:numel(metrics)
    axesHandle = nexttile(layout);
    hold(axesHandle, 'on');
    for i = 1:numel(zones)
        zone = data(data.Controller == zones(i), :);
        plot(axesHandle, zone.Utc, zone.(metrics{metric}), '.', 'Color', colors(i, :), ...
            'MarkerSize', 12, 'DisplayName', char(zones(i)));
    end
    grid(axesHandle, 'on');
    ylabel(axesHandle, labels{metric});
    if metric == 1
        key = legend(axesHandle, 'Orientation', 'horizontal');
        key.Layout.Tile = 'north';
    end
end
title(layout, 'Smart Farm sensor history');
xlabel(layout, 'Sample time (UTC)');
exportgraphics(fig, figurePath, 'Resolution', 170);
end

function value = fieldOr(object, name, fallback)
value = fallback;
if isstruct(object) && isscalar(object) && isfield(object, name)
    value = object.(name);
end
end

function value = readingNumber(object, name, low, high)
value = fieldOr(object, name, NaN);
if ~isnumeric(value) || ~isscalar(value) || ~isfinite(value) || value < low || value > high
    value = NaN;
end
end

function value = readingText(object, name)
field = fieldOr(object, name, '');
value = "";
if ischar(field) && (isrow(field) || isempty(field))
    value = string(field);
end
end

function value = readingFlag(object, name)
field = fieldOr(object, name, NaN);
value = NaN;
if islogical(field) && isscalar(field)
    value = double(field);
end
end

function value = minimumOrNaN(values)
values = values(isfinite(values));
value = NaN;
if ~isempty(values)
    value = min(values);
end
end
