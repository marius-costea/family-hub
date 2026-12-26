// Fake Home Assistant for development and tests: speaks just enough of the WebSocket API
// (auth, get_states, subscribe_events, call_service, ping) to run Family Hub without a Pi.
// SECURITY: the token is supplied by the caller (FAKE_HA_TOKEN); there is no built-in default.
import { timingSafeEqual } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HaState } from '../server/ha/client.ts';
import { attachWs } from './ws-lite.ts';
import type { WsConn } from './ws-lite.ts';

export interface FakeHa {
  port: number;
  calls: Array<{ domain: string; service: string; data: Record<string, unknown>; entity_id?: string }>;
  events: Array<{ event_type: string; data: Record<string, unknown> }>;
  /** Current entity states (read-only use in tests). */
  states: Map<string, HaState>;
  setState(entityId: string, state: string, attributes?: Record<string, unknown>): void;
  /** The next `times` calls of `domain.service` fail like a real HA error (unreachable device etc.). */
  failNext(service: string, times?: number): void;
  /** Drops every client; with `downMs`, also refuses new WebSocket clients that long (an HA restart). */
  disconnectAll(downMs?: number): void;
  /** HA To-do lists (Local To-do / Shopping list stand-in): entity id -> items in HA order. */
  todos: Map<string, FakeTodoItem[]>;
  /** Local To-do config flows that created a list (the backend may create the notes list once). */
  createdLists: string[];
  /** Another HA client (the HA app, a voice assistant) adds an item: subscribers get the push. */
  addTodo(entityId: string, summary: string, status?: 'needs_action' | 'completed'): string;
  close(): Promise<void>;
}

export interface FakeTodoItem { uid: string; summary: string; status: 'needs_action' | 'completed'; description?: string; due?: string }

function hourlyForecast(): unknown[] {
  const out: unknown[] = [];
  const base = new Date();
  base.setMinutes(0, 0, 0);
  for (let i = 1; i <= 24; i++) {
    const t = new Date(base.getTime() + i * 3_600_000);
    out.push({
      datetime: t.toISOString(),
      temperature: Math.round(1 + 4 * Math.sin(((t.getHours() - 6) / 24) * 2 * Math.PI)),
      condition: i < 8 ? 'cloudy' : 'partlycloudy',
      precipitation_probability: i === 15 ? 60 : 5,
    });
  }
  return out;
}

function dailyForecast(): unknown[] {
  return Array.from({ length: 5 }, (_, i) => ({
    datetime: new Date(Date.now() + i * 86_400_000).toISOString(),
    temperature: 3 + i,
    templow: -2 + i,
    condition: 'cloudy',
    precipitation_probability: 13,
  }));
}

export interface FakeHaOptions {
  port?: number;
  host?: string;
  token: string;
  weatherFeatures?: number;
  /** Start with the notes To-do list (`todo.notite`) already present (default: absent, so the backend creates it). */
  notesList?: boolean;
  /** Enable the dedicated fake climate entity only in tests that need climate coverage. */
  climate?: boolean;
  /**
   * Dev/e2e only: expose /__fake/* over HTTP so Playwright can drive the fake from another process.
   * SECURITY: requires the same random token in `x-fake-ha-token`; never enabled in unit tests.
   */
  control?: boolean;
}

export async function startFakeHa(opts: FakeHaOptions): Promise<FakeHa> {
  const now = () => new Date().toISOString();
  const states = new Map<string, HaState>();
  const put = (id: string, state: string, attributes: Record<string, unknown> = {}) =>
    states.set(id, { entity_id: id, state, attributes, last_changed: now(), last_updated: now() });

  put('weather.openweathermap', 'cloudy', {
    friendly_name: 'OpenWeatherMap',
    temperature: 1,
    temperature_unit: '°C',
    humidity: 85,
    supported_features: opts.weatherFeatures ?? 3,
  });
  put('weather.forecast_home', 'sunny', { friendly_name: 'Forecast Home', temperature: 4, supported_features: 1 });
  if (opts.climate) put('climate.thermostat', 'heat', { friendly_name: 'Termostat living', current_temperature: 21, temperature: 21, min_temp: 5, max_temp: 35, supported_features: 1 });
  put('light.living', 'off', { friendly_name: 'Lumină living', supported_color_modes: ['brightness'], brightness: null });
  put('light.kitchen', 'on', { friendly_name: 'Lumină bucătărie', supported_color_modes: ['brightness'], brightness: 204 });
  // Colour bulb (like a Zigbee RGB+CCT one): HA reports hs/color_temp modes and an rgb_color attribute.
  put('light.bedroom', 'off', { friendly_name: 'Lumină dormitor', supported_color_modes: ['color_temp', 'hs'], brightness: null, rgb_color: null, min_color_temp_kelvin: 2200, max_color_temp_kelvin: 6500, color_temp_kelvin: null, color_mode: null });
  put('light.hidden_one', 'off', { friendly_name: 'Ascunsă', supported_color_modes: ['onoff'] });
  put('switch.coffee', 'off', { friendly_name: 'Espressor' });
  // A device setting, like the many Zigbee "child lock" / "LED" switches of a real HA (entity_category: config).
  put('media_player.tv', 'off', { friendly_name: 'Televizor', supported_features: 21437 });
  put('switch.coffee_child_lock', 'off', { friendly_name: 'Espressor Blocare copii' });
  // A speaker with every feature (pause 1, volume 4, mute 8, prev 16, next 32, on 128, off 256,
  // play_media 512, source 2048, play 16384), cover art behind HA's media proxy (the URL carries a token, like in HA).
  put('media_player.kitchen_speaker', 'paused', {
    // + seek 2, shuffle 32768, sound mode 65536, repeat 262144, grouping 524288; a Music Assistant player.
    friendly_name: 'Boxă bucătărie', supported_features: 19389 | 2 | 32768 | 65536 | 262144 | 524288, shuffle: false, repeat: 'off',
    group_members: [], sound_mode_list: ['Normal', 'Voce'], sound_mode: 'Normal', mass_player_type: 'player',
    media_duration: 180, media_position: 42, media_position_updated_at: new Date().toISOString(), volume_level: 0.35, is_volume_muted: false,
    source_list: ['Spotify', 'Bluetooth', 'Radio'], source: 'Spotify', media_title: 'Cântec de iarnă', media_artist: 'Corul copiilor',
    entity_picture: '/api/media_player_proxy/media_player.kitchen_speaker?token=fake-proxy-token&cache=1',
  });
  // Cameras: one with a live stream (feature STREAM 2), one picture-only. Pictures are served at /api/camera_proxy*.
  put('camera.gate', 'idle', { friendly_name: 'Poarta', supported_features: 2, entity_picture: '/api/camera_proxy/camera.gate?token=fake-proxy-token' });
  put('camera.garden', 'idle', { friendly_name: 'Grădina', supported_features: 0, entity_picture: '/api/camera_proxy/camera.garden?token=fake-proxy-token' });
  // NVR: more cameras for the 6 / 8 grids, and a hidden one that must never be offered.
  for (const [id, name, live] of [['driveway', 'Alee', 2], ['backyard', 'Curte spate', 2], ['entrance', 'Intrare', 2], ['garage', 'Garaj', 0],
    ['living_room', 'Living cameră', 2], ['kids_room', 'Camera copiilor', 2], ['hidden_cam', 'Cameră ascunsă', 2]] as const) {
    put(`camera.${id}`, 'idle', { friendly_name: name, supported_features: live, entity_picture: `/api/camera_proxy/camera.${id}?token=fake-proxy-token` });
  }
  // Robot vacuum (start 8192, pause 4, stop 8, return 16, battery 64, locate 512, status 128).
  put('vacuum.robot', 'docked', {
    friendly_name: 'Robot aspirator', supported_features: 8924 | 32, battery_level: 82, status: 'Încărcat',
    fan_speed_list: ['Silent', 'Standard', 'Strong', 'Turbo'], fan_speed: 'Standard', error: 'no_error', low_water_warning: 'no_warning',
    main_brush_left: 64, side_brush_left: 12, filter_left: 80,
  });
  // Dreame-like map camera on the vacuum's device, with its rooms.
  put('camera.robot_map', 'idle', { friendly_name: 'Robot aspirator Hartă', supported_features: 0, entity_picture: '/api/camera_proxy/camera.robot_map?token=fake-proxy-token',
    rooms: { 1: [{ room_id: 1, name: 'Bucătărie', x0: 0, y0: 0, x1: 1, y1: 1 }, { room_id: 2, name: 'Living', x0: 1, y0: 0, x1: 2, y1: 1 }] } });
  // Camera companions on the gate camera's device (Tapo-like): privacy switch and night vision (settings), person sensor.
  put('switch.gate_privacy', 'off', { friendly_name: 'Poarta Confidențialitate' });
  put('select.gate_night_vision', 'auto', { friendly_name: 'Poarta Vedere noapte', device_class: 'night_vision', options: ['auto', 'on', 'off'] });
  put('binary_sensor.gate_person', 'off', { friendly_name: 'Poarta Persoană', device_class: 'occupancy' });
  // Scripts, an air purifier, garden valves, a WLED strip.
  put('script.story_time', 'off', { friendly_name: 'Poveste de seară' });
  put('fan.purifier', 'on', { friendly_name: 'Purificator', supported_features: 57, percentage: 40, preset_modes: ['Auto', 'Silent', 'Favorite'], preset_mode: 'Auto' });
  put('valve.zone_1', 'closed', { friendly_name: 'Zona 1 gazon', supported_features: 3, device_class: 'water' });
  put('light.wled', 'off', { friendly_name: 'Bandă LED', supported_color_modes: ['rgb'], effect_list: ['Solid', 'Rainbow', 'Fireworks'], effect: 'Solid' });
  // Energy (Deye-like), forecast, air quality, a car, a washer, a toothbrush, low batteries, a button, a person.
  put('sensor.pv_power', '2400', { friendly_name: 'Solar', unit_of_measurement: 'W', device_class: 'power' });
  put('sensor.load_power', '900', { friendly_name: 'Consum casă', unit_of_measurement: 'W', device_class: 'power' });
  put('sensor.grid_power', '-1100', { friendly_name: 'Rețea', unit_of_measurement: 'W', device_class: 'power' });
  put('sensor.battery_soc', '76', { friendly_name: 'Baterie casă', unit_of_measurement: '%', device_class: 'battery' });
  put('sensor.battery_power', '-400', { friendly_name: 'Putere baterie', unit_of_measurement: 'W', device_class: 'power' });
  put('sensor.solar_today', '14.2', { friendly_name: 'Producție azi', unit_of_measurement: 'kWh', device_class: 'energy' });
  put('sensor.solar_tomorrow', '9.8', { friendly_name: 'Producție mâine', unit_of_measurement: 'kWh', device_class: 'energy' });
  put('sensor.outdoor_aqi', '42', { friendly_name: 'Calitatea aerului', device_class: 'aqi' });
  put('sensor.car_range', '312', { friendly_name: 'Autonomie', unit_of_measurement: 'km', device_class: 'distance' });
  put('sensor.car_battery', '68', { friendly_name: 'Baterie mașină', unit_of_measurement: '%' });
  put('binary_sensor.car_lock', 'off', { friendly_name: 'Mașina încuiată', device_class: 'lock' });
  put('sensor.washer_state', 'idle', { friendly_name: 'Mașina de spălat Stare', device_class: 'enum', options: ['idle', 'running', 'finished'] });
  put('sensor.washer_remaining', '0', { friendly_name: 'Mașina de spălat Timp rămas', unit_of_measurement: 'min', device_class: 'duration' });
  put('sensor.toothbrush_time', '0', { friendly_name: 'Periuță Timp periaj', unit_of_measurement: 's', device_class: 'duration' });
  put('sensor.door_battery', '12', { friendly_name: 'Senzor ușă Baterie', unit_of_measurement: '%', device_class: 'battery' });
  put('sensor.phone_battery', '9', { friendly_name: 'Telefon Baterie', unit_of_measurement: '%', device_class: 'battery' });
  put('event.remote_button', '2026-12-17T08:00:00.000+00:00', { friendly_name: 'Telecomandă', device_class: 'button', event_types: ['click', 'double'], event_type: 'click' });
  put('person.parent_one', 'home', { friendly_name: 'Părinte', latitude: 1, longitude: 2 });
  put('tts.google_translate', 'unknown', { friendly_name: 'Google Translate' });
  // Outdoor examples.
  put('sensor.outdoor_temperature', '3.5', { friendly_name: 'Temperatură afară', unit_of_measurement: '°C', device_class: 'temperature', state_class: 'measurement' });
  put('sensor.outdoor_humidity', '81', { friendly_name: 'Umiditate afară', unit_of_measurement: '%', device_class: 'humidity', state_class: 'measurement' });
  put('switch.garden_lights', 'off', { friendly_name: 'Lumini grădină' });
  put('lock.front_door', 'locked', { friendly_name: 'Ușa de la intrare' });
  put('climate.living', 'heat', {
    friendly_name: 'Termostat living',
    temperature: 21,
    current_temperature: 20.4,
    min_temp: 7,
    max_temp: 30,
    target_temp_step: 0.5,
    hvac_action: 'heating',
  });
  put('scene.leaving', 'unknown', { friendly_name: 'Plecăm de acasă' });
  put('scene.goodnight', 'unknown', { friendly_name: 'Noapte bună' });
  put('sensor.energy_today', '4.2', { friendly_name: 'Energie azi', unit_of_measurement: 'kWh', device_class: 'energy', state_class: 'total_increasing' });
  put('sensor.living_temperature', '21.4', { friendly_name: 'Temperatură living', unit_of_measurement: '°C', device_class: 'temperature', state_class: 'measurement' });
  put('sensor.washer_power', '0', { friendly_name: 'Mașina de spălat', unit_of_measurement: 'W', device_class: 'power', state_class: 'measurement' });
  put('sensor.bedroom_humidity', '48', { friendly_name: 'Umiditate dormitor', unit_of_measurement: '%', device_class: 'humidity', state_class: 'measurement' });
  // Zigbee health value (entity_category: diagnostic): never offered for tiles or the wall.
  put('sensor.coffee_linkquality', '120', { friendly_name: 'Espressor Linkquality', unit_of_measurement: 'lqi', state_class: 'measurement' });
  put('binary_sensor.kids_window', 'off', { friendly_name: 'Geam camera copiilor', device_class: 'window' });
  put('calendar.family', 'off', { friendly_name: 'Familie', supported_features: 7 });
  put('calendar.ana', 'off', { friendly_name: 'Ana', supported_features: 7 });
  // Like some real calendars: a read-only calendar (no features) and one that can
  // create and delete but NOT update events (supported_features 3).
  put('calendar.holidays', 'off', { friendly_name: 'Sărbători' });
  put('calendar.school', 'off', { friendly_name: 'Școală', supported_features: 3 });
  // HA To-do: TodoListEntityFeature CREATE 1, DELETE 2, UPDATE 4, MOVE 8 (Shopping list and Local To-do have all four).
  // The entity state is the number of open items, like in HA.
  put('todo.shopping_list', '0', { friendly_name: 'Shopping list', supported_features: 15 });
  if (opts.notesList) put('todo.notite', '0', { friendly_name: 'Notițe', supported_features: 127 });
  put('todo.read_only', '0', { friendly_name: 'Doar citire', supported_features: 0 });

  // Local Calendar stand-in: events with uid, like HA's REST /api/calendars/<entity> returns them.
  interface FakeEvent { uid: string; summary: string; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string }; description?: string; location?: string }
  const calendars = new Map<string, FakeEvent[]>([['calendar.family', []], ['calendar.ana', []], ['calendar.holidays', []], ['calendar.school', []]]);
  // HA CalendarEntityFeature: CREATE_EVENT 1, DELETE_EVENT 2, UPDATE_EVENT 4; HA refuses what is not supported.
  const calFeatures = (id: string): number => Number(states.get(id)?.attributes.supported_features ?? 0);
  let uidSeq = 0;
  const nextUid = (): string => `fake-${++uidSeq}`;
  {
    const at = (days: number, h: number, m = 0): string => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(h, m, 0, 0);
      return d.toISOString();
    };
    const day = (days: number): string => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      return d.toISOString().slice(0, 10);
    };
    calendars.get('calendar.family')!.push(
      { uid: nextUid(), summary: 'Cină la bunici', start: { dateTime: at(0, 19) }, end: { dateTime: at(0, 21) }, location: 'not forwarded' },
      { uid: nextUid(), summary: 'Excursie', start: { date: day(3) }, end: { date: day(5) } },
    );
    calendars.get('calendar.ana')!.push({ uid: nextUid(), summary: 'Înot', start: { dateTime: at(1, 17) }, end: { dateTime: at(1, 18) } });
    calendars.get('calendar.holidays')!.push({ uid: nextUid(), summary: 'Zi liberă', start: { date: day(6) }, end: { date: day(7) } });
  }
  const whenMs = (w: { dateTime?: string; date?: string }): number => Date.parse(w.dateTime ?? `${w.date}T00:00:00Z`);

  const registry = {
    areas: [
      { area_id: 'living', name: 'Living' },
      { area_id: 'kitchen', name: 'Bucătărie' },
      { area_id: 'bedroom', name: 'Dormitor' },
      { area_id: 'garden', name: 'Curte' },
    ],
    devices: [{ id: 'dev_kitchen', area_id: 'kitchen', name: 'Corp bucătărie' }, { id: 'dev_robot', area_id: 'living', name: 'Robot' }, { id: 'dev_gate', area_id: 'garden', name: 'Poarta' }],
    entities: [
      { entity_id: 'light.living', area_id: 'living', device_id: null, name: null, original_name: 'Lumină living', disabled_by: null, hidden_by: null },
      { entity_id: 'light.kitchen', area_id: null, device_id: 'dev_kitchen', name: null, original_name: 'Lumină bucătărie', disabled_by: null, hidden_by: null },
      { entity_id: 'light.bedroom', area_id: 'bedroom', device_id: null, name: null, original_name: 'Lumină dormitor', disabled_by: null, hidden_by: null },
      { entity_id: 'light.hidden_one', area_id: null, device_id: null, name: null, original_name: 'Ascunsă', disabled_by: null, hidden_by: 'user' },
      { entity_id: 'switch.coffee', area_id: 'kitchen', device_id: null, name: 'Espressor', original_name: null, disabled_by: null, hidden_by: null },
      { entity_id: 'switch.coffee_child_lock', area_id: 'kitchen', device_id: null, name: null, original_name: 'Blocare copii', disabled_by: null, hidden_by: null, entity_category: 'config' },
      { entity_id: 'climate.living', area_id: 'living', device_id: null, name: null, original_name: 'Termostat living', disabled_by: null, hidden_by: null },
      { entity_id: 'sensor.living_temperature', area_id: 'living', device_id: null, name: null, original_name: 'Temperatură living', disabled_by: null, hidden_by: null },
      { entity_id: 'sensor.bedroom_humidity', area_id: 'bedroom', device_id: null, name: null, original_name: 'Umiditate dormitor', disabled_by: null, hidden_by: null },
      { entity_id: 'camera.gate', area_id: 'garden', device_id: 'dev_gate', name: null, original_name: 'Poarta', disabled_by: null, hidden_by: null, platform: 'tapo_control' },
      { entity_id: 'switch.gate_privacy', area_id: null, device_id: 'dev_gate', name: null, original_name: 'Confidențialitate', disabled_by: null, hidden_by: null, entity_category: 'config', platform: 'tapo_control' },
      { entity_id: 'select.gate_night_vision', area_id: null, device_id: 'dev_gate', name: null, original_name: 'Vedere noapte', disabled_by: null, hidden_by: null, entity_category: 'config', platform: 'tapo_control' },
      { entity_id: 'binary_sensor.gate_person', area_id: 'garden', device_id: 'dev_gate', name: null, original_name: 'Persoană', disabled_by: null, hidden_by: null, platform: 'tapo_control' },
      { entity_id: 'vacuum.robot', area_id: null, device_id: 'dev_robot', name: null, original_name: 'Robot aspirator', disabled_by: null, hidden_by: null, platform: 'dreame_vacuum', translation_key: 'dreame_vacuum' },
      { entity_id: 'camera.robot_map', area_id: null, device_id: 'dev_robot', name: null, original_name: 'Hartă', disabled_by: null, hidden_by: null, platform: 'dreame_vacuum', translation_key: 'map' },
      { entity_id: 'sensor.washer_state', area_id: 'kitchen', device_id: null, name: null, original_name: 'Mașina de spălat Stare', disabled_by: null, hidden_by: null, platform: 'homewhiz', translation_key: 'state' },
      { entity_id: 'sensor.phone_battery', area_id: null, device_id: null, name: null, original_name: 'Telefon Baterie', disabled_by: null, hidden_by: null, platform: 'mobile_app' },
      { entity_id: 'camera.garden', area_id: 'garden', device_id: null, name: null, original_name: 'Grădina', disabled_by: null, hidden_by: null },
      { entity_id: 'camera.hidden_cam', area_id: null, device_id: null, name: null, original_name: 'Cameră ascunsă', disabled_by: null, hidden_by: 'user' },
      { entity_id: 'sensor.outdoor_temperature', area_id: 'garden', device_id: null, name: null, original_name: 'Temperatură afară', disabled_by: null, hidden_by: null },
      { entity_id: 'sensor.outdoor_humidity', area_id: 'garden', device_id: null, name: null, original_name: 'Umiditate afară', disabled_by: null, hidden_by: null },
      { entity_id: 'switch.garden_lights', area_id: 'garden', device_id: null, name: null, original_name: 'Lumini grădină', disabled_by: null, hidden_by: null },
      { entity_id: 'sensor.coffee_linkquality', area_id: 'kitchen', device_id: null, name: null, original_name: 'Espressor Linkquality', disabled_by: null, hidden_by: null, entity_category: 'diagnostic' },
    ],
  };

  const todos = new Map<string, FakeTodoItem[]>([['todo.shopping_list', []], ['todo.read_only', [{ uid: 'ro-1', summary: 'Nu se poate schimba', status: 'needs_action' }]]]);
  if (opts.notesList) todos.set('todo.notite', []);
  // todo/item/subscribe: entity -> (connection, subscription id)
  const todoSubs = new Map<string, Array<{ conn: WsConn; id: number }>>();
  const todoFeatures = (id: string): number => Number(states.get(id)?.attributes.supported_features ?? 0);
  function todoChanged(entity: string): void {
    const items = todos.get(entity) ?? [];
    for (const s of todoSubs.get(entity) ?? []) s.conn.send(JSON.stringify({ id: s.id, type: 'event', event: { items } }));
    fake.setState(entity, String(items.filter((i) => i.status === 'needs_action').length));
  }
  const findItem = (entity: string, ref: unknown): FakeTodoItem | undefined =>
    todos.get(entity)?.find((i) => i.uid === ref) ?? todos.get(entity)?.find((i) => i.summary === ref);

  let downUntil = 0; // simulated outage: refuse WebSocket clients until then
  const failures = new Map<string, number>();
  const conns = new Set<WsConn>();
  const subs = new Map<WsConn, number>();
  const fake: FakeHa = {
    port: 0,
    calls: [],
    events: [],
    states,
    todos,
    createdLists: [],
    addTodo(entityId, summary, status = 'needs_action') {
      const uid = `todo-${++uidSeq}`;
      todos.get(entityId)?.push({ uid, summary, status });
      todoChanged(entityId);
      return uid;
    },
    setState(entityId, state, attributes) {
      const old = states.get(entityId) ?? null;
      put(entityId, state, attributes ?? old?.attributes ?? {});
      for (const [c, id] of subs) {
        c.send(
          JSON.stringify({
            id,
            type: 'event',
            event: {
              event_type: 'state_changed',
              data: { entity_id: entityId, old_state: old, new_state: states.get(entityId) },
            },
          }),
        );
      }
    },
    failNext(service, times = 1) {
      failures.set(service, (failures.get(service) ?? 0) + times);
    },
    disconnectAll(downMs = 0) {
      downUntil = Date.now() + downMs;
      for (const c of conns) c.close();
    },
    close: () =>
      new Promise<void>((done) => {
        for (const c of conns) c.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };

  const server = createServer((req, res) => {
    if (opts.control && req.url?.startsWith('/__fake/')) void control(req, res);
    else if (req.method === 'GET' && req.url?.startsWith('/api/calendars/')) calendarRest(req, res);
    else if (req.method === 'POST' && req.url?.startsWith('/api/config/config_entries/flow')) void configFlow(req, res);
    else if (req.method === 'GET' && /^\/api\/(camera_proxy|camera_proxy_stream|media_player_proxy)\//.test(req.url ?? '')) pictureRest(req, res);
    else if (req.method === 'GET' && req.url?.startsWith('/local/')) {
      // HA serves config/www/ at /local/ (no auth needed, like the real one).
      const f = localFiles.get(decodeURIComponent(req.url.split('?')[0]!));
      if (!f) res.writeHead(404).end();
      else res.writeHead(200, { 'content-type': f.type }).end(f.body);
    } else res.writeHead(404).end();
  });

  // Camera snapshots / MJPEG stream / cover art (HA REST). Bearer token required, like the real API.
  // SECURITY (fake): only known entities; the stream sends a frame per second until the client leaves.
  let frameNo = 0;
  function pictureRest(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void {
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      res.writeHead(401).end();
      return;
    }
    const [, kind, id] = /^\/api\/([a-z_]+)\/([a-z_]+\.[a-z0-9_]+)/.exec(req.url ?? '') ?? [];
    const st = states.get(id ?? '');
    const domain = kind === 'media_player_proxy' ? 'media_player' : 'camera';
    if (!st || !id!.startsWith(`${domain}.`)) {
      res.writeHead(404).end();
      return;
    }
    const width = new URL(req.url ?? '', 'http://x').searchParams.get('width');
    fake.calls.push({ domain: 'rest', service: kind!, data: width ? { width } : {}, entity_id: id });
    if (kind !== 'camera_proxy_stream') {
      res.writeHead(200, { 'content-type': 'image/png' }).end(plan(320, 180, ++frameNo));
      return;
    }
    if (!(Number(st.attributes.supported_features ?? 0) & 2)) {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace;boundary=frame' });
    const send = (): void => {
      const img = plan(320, 180, ++frameNo);
      res.write(`--frame\r\nContent-Type: image/png\r\nContent-Length: ${img.length}\r\n\r\n`);
      res.write(img);
      res.write('\r\n');
    };
    send();
    const timer = setInterval(send, 1000);
    res.on('close', () => clearInterval(timer));
  }

  // Picture-elements dashboard with a grid of two plans plus refusal cases.
  const plan = (w: number, h: number, shade = 0): Buffer => {
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(td));
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) {
      const row = y * (w * 3 + 1);
      for (let x = 0; x < w; x++) {
        const wall = x % 100 < 3 || y % 80 < 3 ? 60 : 235; // grey "rooms"
        if (shade) raw.set([(x + shade * 20) % 256, (y * 2) % 256, 150], row + 1 + x * 3); // camera frames: a moving gradient
        else raw.set([wall, wall, wall + 5 > 255 ? 255 : wall + 5], row + 1 + x * 3);
      }
    }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  };
  const localFiles = new Map<string, { type: string; body: Buffer }>([
    ['/local/plans/parter.png', { type: 'image/png', body: plan(800, 560) }],
    ['/local/plans/etaj.png', { type: 'image/png', body: plan(800, 560) }],
    ['/local/plans/notimage.png', { type: 'image/png', body: Buffer.from('<html>not an image</html>') }],
    ['/local/plans/logo.svg', { type: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') }],
  ]);
  const icon = (entity: string, top: string, left: string, extra: Record<string, unknown> = {}) => ({ type: 'state-icon', entity, tap_action: { action: 'toggle' }, style: { top, left }, ...extra });
  const label = (entity: string, top: string, left: string, extra: Record<string, unknown> = {}) => ({ type: 'state-label', entity, style: { top, left, background: 'rgba(0,0,0,0.45)', color: 'white' }, ...extra });
  const lovelace = new Map<string | null, unknown>([
    [null, { views: [{ title: 'Acasă', cards: [{ type: 'entities', entities: ['light.living'] }] }] }],
    ['dashboard-googlehub', {
      views: [{
        title: 'Casa',
        cards: [
          {
            type: 'grid',
            cards: [
              {
                type: 'picture-elements',
                image: '/local/plans/parter.png',
                elements: [
                  label('sensor.living_temperature', '13%', '30.7%'),
                  icon('light.living', '56%', '81%', { icon: 'mdi:lamp', style: { top: '56%', left: '81%', rotate: '90deg' } }),
                  icon('switch.coffee', '42%', '20%', { icon: 'mdi:coffee' }),
                  icon('media_player.tv', '30.5%', '84%', { icon: 'mdi:television-box', style: { top: '30.5%', left: '84%', rotate: '90deg', transform: 'rotateY(1deg) rotateX(50deg)' } }),
                  icon('switch.coffee', '-89%', '4%', { icon: 'mdi:pine-tree' }),
                  icon('lock.front_door', '10%', '10%'),
                  { type: 'state-label', entity: 'sensor.energy_today', style: { top: '96.5%', left: '36%', color: 'black', 'font-weight': 'bold' } },
                ],
              },
              {
                type: 'picture-elements',
                image: '/local/plans/etaj.png',
                elements: [
                  { type: 'state-label', entity: 'climate.living', attribute: 'hvac_action', style: { top: '10.4%', left: '40%', color: 'gray' } },
                  { type: 'state-label', entity: 'climate.living', attribute: 'current_temperature', style: { top: '10.4%', left: '46.5%', color: 'gray' } },
                  icon('light.kitchen', '34%', '32%', { icon: 'mdi:lightbulb' }),
                  icon('light.bedroom', '71%', '22%', { icon: 'mdi:lightbulb' }),
                ],
              },
            ],
            column_span: 2,
          },
          { type: 'vertical-stack', cards: [
            { type: 'picture-elements', image: 'https://evil.example/x.png', elements: [] },
            { type: 'picture-elements', image: '/local/plans/notimage.png', elements: [] },
            { type: 'picture-elements', image: '/local/plans/logo.svg', elements: [] },
          ] },
        ],
      }],
    }],
  ]);

  // GET /api/calendars/<entity>?start=&end= (HA REST). Bearer token required, like the real API.
  function calendarRest(req: IncomingMessage, res: ServerResponse): void {
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      res.writeHead(401).end();
      return;
    }
    const u = new URL(req.url ?? '', 'http://x');
    const entity = decodeURIComponent(u.pathname.slice('/api/calendars/'.length));
    const list = calendars.get(entity);
    const from = Date.parse(u.searchParams.get('start') ?? '');
    const to = Date.parse(u.searchParams.get('end') ?? '');
    if (!list || Number.isNaN(from) || Number.isNaN(to)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'bad request' }));
      return;
    }
    const out = list
      .filter((e) => whenMs(e.end) > from && whenMs(e.start) < to)
      .map((e) => ({ ...e, recurrence_id: null, rrule: null, description: e.description ?? null, location: e.location ?? null }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  }

  // REST config flow, only the Local To-do handler (two steps: start, then the list name), like HA.
  const flows = new Map<string, string>();
  async function configFlow(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${opts.token}`) return send(401, { message: 'unauthorized' });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: Record<string, any>;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return send(400, { message: 'bad json' });
    }
    const path = (req.url ?? '').split('?')[0]!;
    if (path === '/api/config/config_entries/flow') {
      if (body.handler !== 'local_todo') return send(400, { message: 'Invalid handler specified' });
      const flowId = `flow-${++uidSeq}`;
      flows.set(flowId, 'local_todo');
      return send(200, { type: 'form', flow_id: flowId, handler: 'local_todo', step_id: 'user', data_schema: [{ name: 'todo_list_name', required: true, type: 'string' }], errors: {} });
    }
    const flowId = path.slice('/api/config/config_entries/flow/'.length);
    if (!flows.has(flowId)) return send(404, { message: 'Invalid flow specified' });
    flows.delete(flowId);
    const name = String(body.todo_list_name ?? '').trim();
    if (!name) return send(400, { message: 'todo_list_name required' });
    const slug = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const id = `todo.${slug}`;
    todos.set(id, []);
    fake.createdLists.push(name);
    fake.setState(id, '0', { friendly_name: name, supported_features: 127 });
    send(200, { type: 'create_entry', flow_id: flowId, handler: 'local_todo', title: name, version: 1 });
  }

  const tokenBuf = Buffer.from(opts.token);
  async function control(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown = {}) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const given = Buffer.from(String(req.headers['x-fake-ha-token'] ?? ''));
    if (given.length !== tokenBuf.length || !timingSafeEqual(given, tokenBuf)) return send(401, { error: 'token' });
    let body: Record<string, any> = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 16 * 1024) return send(413);
      }
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return send(400, { error: 'bad_json' });
      }
    }
    const route = `${req.method} ${req.url}`;
    if (route === 'GET /__fake/calls') return send(200, { calls: fake.calls, events: fake.events });
    if (route === 'POST /__fake/reset') {
      fake.calls.length = 0;
      fake.events.length = 0;
      failures.clear();
      return send(200);
    }
    if (route === 'POST /__fake/state' && typeof body.entity_id === 'string' && typeof body.state === 'string') {
      fake.setState(body.entity_id, body.state, body.attributes);
      return send(200);
    }
    if (route === 'POST /__fake/fail' && typeof body.service === 'string') {
      fake.failNext(body.service, Number(body.times ?? 1));
      return send(200);
    }
    if (route === 'GET /__fake/todos') return send(200, Object.fromEntries(todos));
    if (route === 'POST /__fake/todo' && typeof body.entity_id === 'string' && typeof body.summary === 'string' && todos.has(body.entity_id)) {
      return send(200, { uid: fake.addTodo(body.entity_id, body.summary) });
    }
    if (route === 'POST /__fake/disconnect') {
      fake.disconnectAll(Math.min(60_000, Math.max(0, Number(body.down_ms ?? 0))));
      return send(200);
    }
    send(404, { error: 'unknown' });
  }

  attachWs(server, (conn) => {
    if (Date.now() < downUntil) {
      conn.close(); // still "restarting"
      return;
    }
    conns.add(conn);
    conn.on('close', () => {
      conns.delete(conn);
      subs.delete(conn);
      for (const [e, arr] of todoSubs) todoSubs.set(e, arr.filter((x) => x.conn !== conn));
    });
    let authed = false;
    conn.send(JSON.stringify({ type: 'auth_required', ha_version: 'fake' }));

    conn.on('message', (raw: string) => {
      const msg = JSON.parse(raw) as Record<string, any>;
      if (!authed) {
        if (msg.type === 'auth' && msg.access_token === opts.token) {
          authed = true;
          conn.send(JSON.stringify({ type: 'auth_ok', ha_version: 'fake' }));
        } else {
          conn.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token' }));
          conn.close();
        }
        return;
      }
      const ok = (result: unknown = null) => conn.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
      const fail = (message: string) =>
        conn.send(JSON.stringify({ id: msg.id, type: 'result', success: false, error: { code: 'error', message } }));

      switch (msg.type) {
        case 'ping':
          conn.send(JSON.stringify({ id: msg.id, type: 'pong' }));
          break;
        case 'subscribe_events':
          subs.set(conn, msg.id);
          ok();
          break;
        case 'get_states':
          ok([...states.values()]);
          break;
        // HA's UI translations (state names) and the service list (phone notify services).
        case 'frontend/get_translations': {
          const ro = msg.language === 'ro';
          const all: Record<string, string> = msg.category === 'entity'
            ? { 'component.homewhiz.entity.sensor.state.state.running': ro ? 'Spală' : 'Washing', 'component.homewhiz.entity.sensor.state.state.idle': ro ? 'Oprită' : 'Idle', 'component.homewhiz.entity.sensor.state.state.finished': ro ? 'Gata' : 'Done' }
            : { 'component.vacuum.entity_component._.state.docked': ro ? 'Andocat' : 'Docked', 'component.vacuum.entity_component._.state.cleaning': ro ? 'Curăță' : 'Cleaning' };
          ok({ resources: all });
          break;
        }
        case 'get_services':
          ok({ notify: { mobile_app_parent_phone: {}, persistent_notification: {} }, light: { turn_on: {} } });
          break;
        case 'todo/item/list': {
          const list = todos.get(msg.entity_id);
          if (!list) return fail('Entity not found');
          ok({ items: list });
          break;
        }
        case 'todo/item/subscribe': {
          const list = todos.get(msg.entity_id);
          if (!list) return fail('Entity not found');
          const arr = todoSubs.get(msg.entity_id) ?? [];
          arr.push({ conn, id: msg.id });
          todoSubs.set(msg.entity_id, arr);
          ok();
          conn.send(JSON.stringify({ id: msg.id, type: 'event', event: { items: list } }));
          break;
        }
        case 'unsubscribe_events':
          for (const [e, arr] of todoSubs) todoSubs.set(e, arr.filter((x) => !(x.conn === conn && x.id === msg.subscription)));
          ok();
          break;
        case 'todo/item/move': {
          const list = todos.get(msg.entity_id);
          if (!list) return fail('Entity not found');
          if (!(todoFeatures(msg.entity_id) & 8)) return fail('To-do list does not support moving items');
          const from = list.findIndex((i) => i.uid === msg.uid);
          if (from < 0) return fail(`Item '${String(msg.uid)}' not found`);
          const [it] = list.splice(from, 1);
          const after = msg.previous_uid ? list.findIndex((i) => i.uid === msg.previous_uid) : -1;
          if (msg.previous_uid && after < 0) {
            list.splice(from, 0, it!);
            return fail(`Item '${String(msg.previous_uid)}' not found`);
          }
          list.splice(after + 1, 0, it!);
          ok();
          todoChanged(msg.entity_id);
          break;
        }
        case 'lovelace/dashboards/list':
          ok([{ id: 'dashboard_googlehub', url_path: 'dashboard-googlehub', title: 'GoogleHub', mode: 'storage', icon: 'mdi:google', require_admin: false, show_in_sidebar: true }]);
          break;
        case 'lovelace/config': {
          const cfg = lovelace.get((msg.url_path as string | undefined) ?? null);
          if (!cfg) return fail('Unknown config specified');
          ok(cfg);
          break;
        }
        case 'config/area_registry/list':
          ok(registry.areas);
          break;
        case 'config/device_registry/list':
          ok(registry.devices);
          break;
        case 'config/entity_registry/list':
          ok(registry.entities);
          break;
        case 'calendar/event/update':
        case 'calendar/event/delete': {
          const list = calendars.get(msg.entity_id);
          const idx = list?.findIndex((e) => e.uid === msg.uid) ?? -1;
          if (!list || idx < 0) return fail('Unable to find event with uid');
          if (!(calFeatures(msg.entity_id) & (msg.type === 'calendar/event/delete' ? 2 : 4))) return fail('Calendar does not support this action');
          fake.calls.push({ domain: 'calendar', service: msg.type.split('/')[2], data: msg, entity_id: msg.entity_id });
          if (msg.type === 'calendar/event/delete') list.splice(idx, 1);
          else {
            const ev = msg.event ?? {};
            if (typeof ev.summary !== 'string' || !ev.dtstart || !ev.dtend) return fail('invalid event');
            const when = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? { date: v } : { dateTime: v });
            // Like HA's Local Calendar: the event is replaced, fields not sent (description, location) are cleared.
            list[idx] = { uid: list[idx]!.uid, summary: ev.summary, start: when(ev.dtstart), end: when(ev.dtend), ...(typeof ev.description === 'string' ? { description: ev.description } : {}) };
          }
          ok(null);
          break;
        }
        case 'recorder/statistics_during_period': {
          // Like HA: {statistic_id: [{start: ms, end: ms, mean|change}]}, hourly, only sensors with a state_class.
          if (typeof msg.start_time !== 'string' || !Array.isArray(msg.statistic_ids)) return fail('invalid statistics request');
          const start = Date.parse(msg.start_time);
          const end = typeof msg.end_time === 'string' ? Date.parse(msg.end_time) : Date.now();
          const step = ({ '5minute': 300_000, hour: 3_600_000, day: 86_400_000 } as Record<string, number>)[msg.period ?? 'hour'];
          if (!step) return fail(`invalid period ${String(msg.period)}`);
          const out: Record<string, unknown[]> = {};
          for (const id of msg.statistic_ids as string[]) {
            const st = states.get(id);
            const cls = st?.attributes.state_class;
            if (!st || !cls) continue;
            const rows: unknown[] = [];
            let i = 0;
            for (let t = start; t < end; t += step, i++) {
              const wave = Math.sin(i / 3.8);
              rows.push(cls === 'measurement'
                ? { start: t, end: t + step, mean: Math.round((Number(st.state) + wave * 1.5) * 10) / 10 }
                : { start: t, end: t + step, change: Math.round(Math.max(0, 0.2 + wave * 0.18) * (step / 3_600_000) * 100) / 100 });
            }
            out[id] = rows;
          }
          fake.calls.push({ domain: 'recorder', service: 'statistics_during_period', data: { ids: msg.statistic_ids, period: msg.period ?? 'hour' } });
          ok(out);
          break;
        }
        case 'history/history_during_period': {
          // Like HA with minimal_response + no_attributes: {entity_id: [{s, lu (epoch s)}]}, one change per minute here.
          if (typeof msg.start_time !== 'string' || !Array.isArray(msg.entity_ids)) return fail('invalid history request');
          const start = Date.parse(msg.start_time);
          const end = typeof msg.end_time === 'string' ? Date.parse(msg.end_time) : Date.now();
          const out: Record<string, unknown[]> = {};
          for (const id of msg.entity_ids as string[]) {
            const st = states.get(id);
            if (!st) continue;
            const rows: unknown[] = [];
            let i = 0;
            if (Number.isFinite(Number(st.state)) && st.state.trim() !== '') {
              for (let t = start; t < end; t += 60_000, i++) rows.push({ s: String(Math.round((Number(st.state) + Math.sin(i / 2.5)) * 10) / 10), lu: t / 1000 });
            } else {
              // A word state (on / off, open / closed...): only changes, every 30 min, ending in the current state.
              const other = ({ on: 'off', off: 'on', open: 'closed', closed: 'open' } as Record<string, string>)[st.state] ?? st.state;
              const n = Math.floor((end - start) / 1_800_000);
              for (let k = 0; k <= n; k++) rows.push({ s: (n - k) % 2 === 0 ? st.state : other, lu: (start + k * 1_800_000) / 1000 });
            }
            out[id] = rows;
          }
          fake.calls.push({ domain: 'history', service: 'history_during_period', data: { ids: msg.entity_ids } });
          ok(out);
          break;
        }
        case 'fire_event':
          if (typeof msg.event_type !== 'string') return fail('event_type required');
          fake.events.push({ event_type: msg.event_type, data: msg.event_data ?? {} });
          ok({ context: {} });
          break;
        case 'call_service': {
          const entity = msg.target?.entity_id as string | undefined;
          fake.calls.push({ domain: msg.domain, service: msg.service, data: msg.service_data ?? {}, entity_id: entity });
          const key = `${msg.domain}.${msg.service}`;
          const left = failures.get(key) ?? 0;
          if (left > 0) {
            failures.set(key, left - 1);
            return fail(`Failed to call ${key}: device unreachable`);
          }
          if (msg.domain === 'weather' && msg.service === 'get_forecasts') {
            const type = msg.service_data?.type as string;
            const features = Number(states.get(entity ?? '')?.attributes.supported_features ?? 0);
            const bit = type === 'hourly' ? 2 : type === 'daily' ? 1 : 4;
            if (!entity || !states.has(entity) || !(features & bit)) return fail(`unsupported forecast type ${type}`);
            const forecast = type === 'hourly' ? hourlyForecast() : dailyForecast();
            return ok({ context: {}, response: { [entity]: { forecast } } });
          }
          if (msg.domain === 'calendar' && msg.service === 'create_event') {
            const list = calendars.get(entity ?? '');
            const d = (msg.service_data ?? {}) as Record<string, string>;
            if (!list) return fail('calendar not found');
            if (!(calFeatures(entity!) & 1)) return fail('Calendar does not support creating events');
            if (typeof d.summary !== 'string') return fail('summary required');
            const ev: FakeEvent = d.start_date
              ? { uid: nextUid(), summary: d.summary, start: { date: d.start_date }, end: { date: d.end_date! } }
              : { uid: nextUid(), summary: d.summary, start: { dateTime: d.start_date_time! }, end: { dateTime: d.end_date_time! } };
            if (typeof d.description === 'string') ev.description = d.description;
            if (whenMs(ev.end) <= whenMs(ev.start)) return fail('Expected end time to be after start time');
            list.push(ev);
            return ok({ context: {} });
          }
          if (msg.domain === 'todo') {
            const list = todos.get(entity ?? '');
            const d = (msg.service_data ?? {}) as Record<string, any>;
            if (!list) return fail('Entity not found');
            const need = { add_item: 1, remove_item: 2, remove_completed_items: 2, update_item: 4 }[msg.service as string] ?? 0;
            if (!need) return fail(`Service todo.${msg.service} not found`);
            if (!(todoFeatures(entity!) & need)) return fail('Entity does not support this service');
            if (msg.service === 'add_item') {
              if (typeof d.item !== 'string' || !d.item.trim()) return fail('item required');
              if ('due_date' in d && !(todoFeatures(entity!) & 16)) return fail('This entity does not support setting field: due_date');
              list.push({ uid: `todo-${++uidSeq}`, summary: d.item, status: 'needs_action', ...(typeof d.due_date === 'string' ? { due: d.due_date } : {}) });
            } else if (msg.service === 'update_item') {
              const it = findItem(entity!, d.item);
              if (!it) return fail(`Unable to find To-do item '${String(d.item)}'`);
              if (typeof d.rename === 'string') it.summary = d.rename;
              if ('due_date' in d) {
                if (!(todoFeatures(entity!) & 16)) return fail('This entity does not support setting field: due_date');
                if (d.due_date === null) delete it.due;
                else it.due = String(d.due_date);
              }
              if (d.status === 'needs_action' || d.status === 'completed') it.status = d.status;
            } else if (msg.service === 'remove_item') {
              const refs = Array.isArray(d.item) ? d.item : [d.item];
              const found = refs.map((r: unknown) => findItem(entity!, r));
              if (found.some((f: unknown) => !f)) return fail('Unable to find To-do item');
              todos.set(entity!, list.filter((i) => !found.includes(i)));
            } else {
              todos.set(entity!, list.filter((i) => i.status !== 'completed'));
            }
            ok({ context: {} });
            todoChanged(entity!);
            break;
          }
          if (entity && states.has(entity)) {
            const cur = states.get(entity)!;
            const d = (msg.service_data ?? {}) as Record<string, unknown>;
            if (msg.domain === 'light' || msg.domain === 'switch' || (msg.domain === 'media_player' && ['turn_on', 'turn_off', 'toggle'].includes(msg.service as string))) {
              const turnOn = msg.service === 'turn_on' || (msg.service === 'toggle' && cur.state !== 'on');
              const attrs = { ...cur.attributes };
              if (msg.domain === 'light') {
                if (!turnOn) attrs.brightness = null;
                else if (typeof d.brightness_pct === 'number') attrs.brightness = Math.round(d.brightness_pct * 2.55);
                else attrs.brightness = cur.attributes.brightness ?? 255;
                const modes = (Array.isArray(cur.attributes.supported_color_modes) ? cur.attributes.supported_color_modes : []) as string[];
                const colour = modes.some((m) => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m));
                if (Array.isArray(d.rgb_color) && !colour) return fail('Light does not support colour');
                if (colour) attrs.rgb_color = !turnOn ? null : Array.isArray(d.rgb_color) ? d.rgb_color : (cur.attributes.rgb_color ?? [255, 255, 255]);
                // Warm / cool white: only lights with the color_temp mode; it and a colour exclude each other (like HA).
                if (typeof d.color_temp_kelvin === 'number' && !modes.includes('color_temp')) return fail('Light does not support color temperature');
                if (turnOn && typeof d.color_temp_kelvin === 'number') ((attrs.color_temp_kelvin = d.color_temp_kelvin), (attrs.color_mode = 'color_temp'));
                else if (turnOn && Array.isArray(d.rgb_color)) ((attrs.color_temp_kelvin = null), (attrs.color_mode = 'hs'));
                if (!turnOn && modes.includes('color_temp')) attrs.color_mode = null;
                if (typeof d.effect === 'string') {
                  if (!(cur.attributes.effect_list as string[] | undefined)?.includes(d.effect)) return fail('Effect not supported');
                  attrs.effect = d.effect;
                }
              }
              fake.setState(entity, turnOn ? 'on' : 'off', attrs);
            } else if (msg.domain === 'climate' && msg.service === 'set_temperature') {
              fake.setState(entity, cur.state, { ...cur.attributes, temperature: d.temperature });
            } else if (msg.domain === 'media_player') {
              const a = { ...cur.attributes };
              const svc = msg.service as string;
              let state = cur.state;
              if (svc === 'media_play_pause') state = cur.state === 'playing' ? 'paused' : 'playing';
              else if (svc === 'media_play') state = 'playing';
              else if (svc === 'media_pause') state = 'paused';
              else if (svc === 'media_next_track' || svc === 'media_previous_track') a.media_title = `Piesa ${++frameNo}`;
              else if (svc === 'volume_set') a.volume_level = d.volume_level;
              else if (svc === 'shuffle_set') a.shuffle = d.shuffle;
              else if (svc === 'repeat_set') a.repeat = d.repeat;
              else if (svc === 'select_sound_mode') {
                if (!(a.sound_mode_list as string[] | undefined)?.includes(d.sound_mode as string)) return fail('Unknown sound mode');
                a.sound_mode = d.sound_mode;
              } else if (svc === 'join') a.group_members = [entity, ...(d.group_members as string[])];
              else if (svc === 'unjoin') a.group_members = [];
              else if (svc === 'volume_mute') a.is_volume_muted = d.is_volume_muted;
              else if (svc === 'select_source') {
                if (!(a.source_list as string[] | undefined)?.includes(d.source as string)) return fail('Unknown source');
                a.source = d.source;
              } else if (svc === 'play_media') {
                state = 'playing';
                a.media_title = 'Radio';
                a.media_artist = null;
                a.source = 'Radio';
              } else return fail(`Service media_player.${svc} not found`);
              fake.setState(entity, state, a);
            } else if (msg.domain === 'vacuum' && msg.service === 'set_fan_speed') {
              if (!(cur.attributes.fan_speed_list as string[]).includes(d.fan_speed as string)) return fail('Invalid fan speed');
              fake.setState(entity, cur.state, { ...cur.attributes, fan_speed: d.fan_speed });
            } else if (msg.domain === 'dreame_vacuum' && msg.service === 'vacuum_clean_segment') {
              if (!Array.isArray(d.segments)) return fail('segments required');
              fake.setState(entity, 'cleaning', { ...cur.attributes, status: 'Curăță camerele' });
            } else if (msg.domain === 'music_assistant' && msg.service === 'play_media') {
              if (d.media_type !== 'radio' || typeof d.media_id !== 'string') return fail('bad media');
              fake.setState(entity, 'playing', { ...cur.attributes, media_title: 'Radio', media_artist: null, source: 'Radio' });
            } else if (msg.domain === 'tts' && msg.service === 'speak') {
              if (typeof d.message !== 'string' || !Array.isArray(d.media_player_entity_id)) return fail('bad tts');
            } else if (msg.domain === 'script' && msg.service === 'turn_on') {
              fake.setState(entity, 'off', { ...cur.attributes, last_triggered: new Date().toISOString() });
            } else if (msg.domain === 'fan') {
              const a = { ...cur.attributes };
              let state = cur.state;
              if (msg.service === 'turn_on') state = 'on';
              else if (msg.service === 'turn_off') state = 'off';
              else if (msg.service === 'toggle') state = cur.state === 'on' ? 'off' : 'on';
              else if (msg.service === 'set_percentage') (a.percentage = d.percentage), (state = 'on');
              else if (msg.service === 'set_preset_mode') {
                if (!(a.preset_modes as string[]).includes(d.preset_mode as string)) return fail('Invalid preset');
                a.preset_mode = d.preset_mode;
              } else return fail(`Service fan.${msg.service} not found`);
              fake.setState(entity, state, a);
            } else if (msg.domain === 'valve') {
              const next = { open_valve: 'open', close_valve: 'closed' }[msg.service as string];
              if (!next) return fail(`Service valve.${msg.service} not found`);
              fake.setState(entity, next, cur.attributes);
            } else if (msg.domain === 'select' && msg.service === 'select_option') {
              if (!(cur.attributes.options as string[]).includes(d.option as string)) return fail('Invalid option');
              fake.setState(entity, d.option as string, cur.attributes);
            } else if (msg.domain === 'vacuum') {
              const next = { start: 'cleaning', pause: 'paused', stop: 'idle', return_to_base: 'returning', locate: cur.state }[msg.service as string];
              if (!next) return fail(`Service vacuum.${msg.service} not found`);
              fake.setState(entity, next, { ...cur.attributes, status: next === 'cleaning' ? 'Curăță' : cur.attributes.status });
            } else if (msg.domain === 'scene' && msg.service === 'turn_on') {
              fake.setState(entity, new Date().toISOString());
            }
          }
          ok({ context: {} });
          break;
        }
        default:
          fail(`unknown command ${String(msg.type)}`);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  fake.port = (server.address() as { port: number }).port;
  return fake;
}

// Run standalone:  FAKE_HA_TOKEN=<your-random-value> npm run dev:fake-ha
if (import.meta.url === `file://${process.argv[1]}`) {
  const token = process.env.FAKE_HA_TOKEN;
  if (!token) {
    console.error('Set FAKE_HA_TOKEN (any random value, e.g. from `openssl rand -hex 16`).');
    process.exit(1);
  }
  const fake = await startFakeHa({
    port: Number(process.env.PORT ?? 8123),
    host: process.env.FAKE_HA_HOST,
    token,
    control: process.env.FAKE_HA_CONTROL === '1',
  });
  console.log(`fake HA listening on ws://127.0.0.1:${fake.port}/api/websocket`);
}
