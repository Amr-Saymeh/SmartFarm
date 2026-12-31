function tests = TestAnalyzeFarm
tests = functiontests(localfunctions);
end

function testMixedHistory(testCase)
path = [tempname '.ndjson'];
fixture = fopen(path, 'wt');
assert(fixture ~= -1);
closeFixture = onCleanup(@() fclose(fixture));
record.at = 40000;
record.sample = struct('v', 1, 'controller', 'field-east', 'run', 'demo', ...
    'seq', 1, 'sensor', struct('soilA', 21, 'soilB', 23));
fprintf(fixture, '%s\n', jsonencode(record));
record.at = 42000;
record.sample.seq = 2;
record.sample.sensor.nitrogenMgKg = 43.25;
record.sample.sensor.phosphorusMgKg = 25;
record.sample.sensor.potassiumMgKg = 102.72;
probe = struct('id', 'field-east-probe-01', 'nitrogenMgKg', 43.25, ...
    'phosphorusMgKg', 25, 'potassiumMgKg', 102.72, 'crop', 'lettuce', ...
    'state', 'growing', 'growthPct', 17.3, 'healthPct', 97);
offline = probe;
offline.id = 'field-east-probe-02';
offline.nitrogenMgKg = NaN;
record.sample.probes = [probe, offline];
fprintf(fixture, '%s\n%s\n', jsonencode(record), jsonencode(record));
clear closeFixture
deleteFixture = onCleanup(@() delete(path)); %#ok<NASGU>
[summary, readings, probes] = AnalyzeFarm(path, '');
verifyEqual(testCase, height(readings), 2);
verifyTrue(testCase, isnan(readings.NitrogenMgKg(1)));
verifyEqual(testCase, summary.MeanNitrogenMgKg, 43.25);
verifyEqual(testCase, summary.MeanPhosphorusMgKg, 25);
verifyEqual(testCase, summary.MeanPotassiumMgKg, 102.72);
verifyEqual(testCase, probes.Probe, ["field-east-probe-01"; "field-east-probe-02"]);
verifyEqual(testCase, probes.Crop(1), "lettuce");
verifyEqual(testCase, probes.GrowthPct(1), 17.3);
verifyTrue(testCase, isnan(probes.NitrogenMgKg(2)));
end
