import test from 'node:test';
import assert from 'node:assert/strict';
import { hardDeniedName, hardDeniedEntityMetadata, safetyClassAllowsControl } from '../server/mcp/policy.ts';

test('MCP hard deny covers capitals, diacritics, Romanian inflections and camelCase', () => {
  for (const name of [
    'Front Door', 'Garage Door', 'GarageDoor', 'Door Lock', 'Ușă intrare', 'Ușile din spate', 'Poarta', 'Porții',
    'Garajul', 'Lacăt', 'Alarma casei', 'Pompei', 'Electrovalvă', 'switch.gate_privacy', 'switch.usa2', 'switch.front_camera_privacy', 'Camera video curte', 'switch.doorbell_chime',
    'switch.nvr_recording', 'switch.camera_motion_detection', 'switch.frontdoor_strike', 'switch.smoke_detector',
    'switch.gas_heater', 'Robinet gaz', 'switch.water_main', 'switch.keypad_disarm',
  ]) assert.equal(hardDeniedName(name), true, name);
});

test('MCP hard deny leaves ordinary names alone', () => {
  for (const name of [
    'light.living', 'Lampă birou', 'Veioză portocalie', 'USB încărcător', 'switch.releu_1', 'Vanilie', 'Aspirator', 'Clock', 'Lumină cameră copii', 'Camera mare', 'Gazon',
  ]) assert.equal(hardDeniedName(name), false, name);
});

test('MCP control requires a domain-matched explicit safety class', () => {
  assert.equal(safetyClassAllowsControl('unclassified', 'switch'), false);
  assert.equal(safetyClassAllowsControl('safety_critical', 'switch'), false);
  assert.equal(safetyClassAllowsControl('lighting', 'switch'), false);
  assert.equal(safetyClassAllowsControl('verified_safe_switch', 'switch'), true);
  assert.equal(safetyClassAllowsControl('verified_safe_switch', 'light'), false);
  assert.equal(safetyClassAllowsControl('climate', 'climate'), true);
});

test('MCP hard-denies safety-critical HA device classes independent of entity names', () => {
  for (const device_class of ['water', 'gas', 'opening', 'garage', 'lock', 'safety', 'smoke', 'moisture', 'valve', 'pump']) {
    assert.equal(hardDeniedEntityMetadata({ device_class }), true, device_class);
  }
  assert.equal(hardDeniedEntityMetadata({ device_class: 'outlet' }), false);
  assert.equal(hardDeniedEntityMetadata({}), false);
});
