const test = require('node:test');
const assert = require('node:assert');
const events = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const API = require('../huemagic/utils/api');

// KEEP THE BRIDGE OFF THE NETWORK: start() WAITS ON A PROMISE THAT NEVER SETTLES
API.init = function() { return new Promise(function() {}); };

//
// THE SMALLEST NODE-RED THAT hue-bridge-config NEEDS
function stubRED()
{
	let registered = {};

	return {
		nodes: {
			createNode: function(node, config)
			{
				Object.assign(node, events.EventEmitter.prototype);
				events.EventEmitter.call(node);
				node.log = function() {};
				node.error = function() {};
			},
			registerType: function(type, constructor) { registered[type] = constructor; },
			getNode: function() { return null; }
		},
		httpAdmin: { get: function() {} },
		auth: { needsPermission: function() { return function() {}; } },
		_: function(key) { return key; },
		util: { cloneMessage: function(m) { return m; } },
		registered: registered
	};
}

function newBridge()
{
	const RED = stubRED();
	require('../huemagic/hue-bridge-config.js')(RED);

	const bridge = Object.create(null);
	const HueBridge = RED.registered["hue-bridge"];

	// CALL THE CONSTRUCTOR THE WAY NODE-RED DOES
	const instance = {};
	HueBridge.call(instance, { id: "bridge-1", bridge: "127.0.0.1", key: "x" });

	return instance;
}

test('subscriptions: subscribe gives back a working disposer', function()
{
	const bridge = newBridge();
	let received = 0;

	const off = bridge.subscribe("light", "light-1", function() { received += 1; });
	assert.strictEqual(typeof off, "function", "subscribe has to return the disposer");

	bridge.events.emit("bridge-1_light-1", { updatedType: "light", services: ["light"], suppressMessage: false });
	assert.strictEqual(received, 1);

	off();

	bridge.events.emit("bridge-1_light-1", { updatedType: "light", services: ["light"], suppressMessage: false });
	assert.strictEqual(received, 1, "no more messages after detaching");
});

test('subscriptions: a redeploy does not stack listeners on the surviving config node', function()
{
	const bridge = newBridge();
	const eventName = "bridge-1_light-1";
	let calls = 0;

	// THREE DEPLOYS OF THE SAME NODE, EACH ONE DETACHING BEFORE THE NEXT
	for(let deploy = 0; deploy < 3; deploy++)
	{
		const off = bridge.subscribe("light", "light-1", function() { calls += 1; });
		assert.strictEqual(bridge.events.listenerCount(eventName), 1, "deploy " + deploy + " must not stack listeners");
		off();
	}

	assert.strictEqual(bridge.events.listenerCount(eventName), 0);

	bridge.events.emit(eventName, { updatedType: "light", services: ["light"], suppressMessage: false });
	assert.strictEqual(calls, 0);
});

test('subscriptions: universal mode detaches from the global channel too', function()
{
	const bridge = newBridge();
	const eventName = "bridge-1_globalResourceUpdates";

	const off = bridge.subscribe("motion", null, function() {});
	assert.strictEqual(bridge.events.listenerCount(eventName), 1);

	off();
	assert.strictEqual(bridge.events.listenerCount(eventName), 0);
});

test('subscriptions: every node detaches from the bridge when it is closed', function()
{
	const nodes = path.join(__dirname, '..', 'huemagic');
	let offenders = [];

	for(const file of fs.readdirSync(nodes).filter(function(f) { return f.endsWith('.js') && f !== 'hue-bridge-config.js'; }))
	{
		const source = fs.readFileSync(path.join(nodes, file), 'utf8');
		if(!source.includes('bridge.subscribe(')) { continue; }

		if(!/this\.unsubscribe = bridge\.subscribe\(/.test(source)) { offenders.push(file + ": does not keep the disposer"); }
		if(!/scope\.unsubscribe\(\)/.test(source)) { offenders.push(file + ": never calls the disposer on close"); }
	}

	assert.deepStrictEqual(offenders, [], "nodes that would leak listeners on redeploy");
});

//
// EVERY EVENT-CAPABLE NODE GATES ITS OUTPUT THE SAME WAY
test('events: the output gate honours skipevents, initevents and onlycommands', function()
{
	const nodes = ["hue-light","hue-group","hue-motion","hue-contact","hue-temperature",
	               "hue-brightness","hue-buttons","hue-rules","hue-speaker","hue-automation","hue-syncbox"];

	// THE GUARD AS IT IS WRITTEN IN THE NODES
	const gate = function(config, info, lastCommand, hasEvent)
	{
		return (!config.skipevents && (hasEvent !== false) && (config.initevents || info.suppressMessage == false) && (!config.onlycommands || lastCommand !== null));
	};

	const update = { suppressMessage: false };
	const init = { suppressMessage: true };

	// DEFAULT: EVERY UPDATE IS REPORTED, THE INITIALIZATION IS NOT
	assert.strictEqual(gate({}, update, null), true);
	assert.strictEqual(gate({}, init, null), false);
	assert.strictEqual(gate({ initevents: true }, init, null), true);
	assert.strictEqual(gate({ skipevents: true }, update, {}), false, "skipevents wins over everything");

	// ONLYCOMMANDS: SILENT UNTIL A COMMAND CAME IN
	assert.strictEqual(gate({ onlycommands: true }, update, null), false, "a change from the app stays silent");
	assert.strictEqual(gate({ onlycommands: true }, update, { payload: true }), true, "the answer to a command is reported");
	assert.strictEqual(gate({ onlycommands: true, initevents: true }, init, null), false);

	// AND EVERY NODE REALLY CARRIES THAT GUARD
	for(const node of nodes)
	{
		const source = fs.readFileSync(path.join(__dirname, '..', 'huemagic', node + '.js'), 'utf8');
		assert.ok(source.includes("!config.onlycommands || scope.lastCommand !== null"), node + " has to gate on onlycommands");
		assert.ok(source.includes("scope.lastCommand = null"), node + " has to reset the last command after sending");
	}
});

//
// A BRIDGE THAT IS STILL BOOTING MAY LIST A DEVICE WITHOUT ITS SERVICES (#459)
const lamp = function() { return { id: "dev-1", type: "device", metadata: { name: "Lamp" }, services: [ { rid: "light-1", rtype: "light" } ] }; };
const lampLight = function() { return { id: "light-1", type: "light", owner: { rid: "dev-1", rtype: "device" }, on: { on: false } }; };
const lampEvent = function(on) { return [ { id: "light-1", type: "light", owner: { rid: "dev-1", rtype: "device" }, on: { on: on } } ]; };
const flush = function() { return new Promise(function(resolve) { setImmediate(resolve); }); };

function listenToEvents(t, bridge)
{
	let onEvent = null;
	const subscribe = API.subscribe;
	API.subscribe = function(config, callback) { onEvent = callback; return Promise.resolve(true); };
	t.after(function() { API.subscribe = subscribe; });

	bridge.refreshStatesSSE();
	return function(updates, eventType) { onEvent(updates, eventType); };
}

test('events: an event the resource map does not know re-reads the resources from the bridge', async function(t)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1765000000000 });
	const bridge = newBridge();
	const sendEvent = listenToEvents(t, bridge);

	// THE BRIDGE GAVE THE LAMP WITHOUT ITS SERVICES WHEN IT CAME UP MORE THAN A MINUTE AGO
	bridge.resources = await API.processResources([ lamp() ]);
	t.mock.timers.tick(61000);
	bridge.getAllResources = function() { return Promise.resolve([ lamp(), lampLight() ]); };

	let updates = 0;
	bridge.subscribe("light", "dev-1", function(info) { if(info.suppressMessage === false) { updates += 1; } });

	// THE FIRST EVENT CANNOT BE PLACED, BUT IT HEALS THE MAP
	sendEvent(lampEvent(true), "update");
	t.mock.timers.tick(5000);
	await flush();
	t.mock.timers.tick(500);
	await flush();

	// THE RE-READ MAP HAS THE LAMP OFF, SO SWITCHING IT ON IS A CHANGE
	sendEvent(lampEvent(true), "update");
	assert.strictEqual(updates, 1, "the lamp has to be heard again without a restart");
});

test('events: unknown events re-read the resources at most once a minute and never postpone a pending re-read', async function(t)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1765000000000 });
	const bridge = newBridge();
	const sendEvent = listenToEvents(t, bridge);

	// THE SERVICE STAYS UNKNOWN, LIKE A RESOURCE THE BRIDGE NEVER LISTS UNDER ITS OWNER
	bridge.resources = await API.processResources([ lamp() ]);
	t.mock.timers.tick(61000);
	let reads = 0;
	bridge.getAllResources = function() { reads += 1; return Promise.resolve([ lamp() ]); };

	// A STEADY TRICKLE OF EVENTS MUST NOT KEEP PUSHING THE RE-READ AWAY
	for(let s = 0; s < 5; s++) { sendEvent(lampEvent(true), "update"); t.mock.timers.tick(1000); }
	await flush();
	t.mock.timers.tick(500);
	await flush();
	assert.strictEqual(reads, 1, "re-read 5 seconds after the first unknown event");

	// WITHIN THE MINUTE: NO NEW RE-READ
	sendEvent(lampEvent(true), "update");
	t.mock.timers.tick(50000);
	await flush();
	assert.strictEqual(reads, 1, "at most once a minute");

	// A MINUTE LATER: TRY AGAIN
	t.mock.timers.tick(10000);
	sendEvent(lampEvent(true), "update");
	t.mock.timers.tick(5000);
	await flush();
	assert.strictEqual(reads, 2, "the next unknown event after a minute re-reads again");
	t.mock.timers.tick(500);
});

test('events: a device that sends a new list of its services keeps the ones it has', async function(t)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1765000000000 });
	const bridge = newBridge();
	const sendEvent = listenToEvents(t, bridge);

	bridge.resources = await API.processResources([ lamp(), lampLight() ]);
	t.mock.timers.tick(61000);
	let reads = 0;
	bridge.getAllResources = function() { reads += 1; return Promise.resolve([ lamp(), lampLight() ]); };

	let updates = 0;
	bridge.subscribe("light", "dev-1", function(info) { if(info.suppressMessage === false) { updates += 1; } });

	// THE LIST ONLY NAMES THE SERVICES, IT MUST NOT REPLACE THE RESOLVED ONES
	sendEvent([ { id: "dev-1", type: "device", services: [ { rid: "light-1", rtype: "light" } ] } ], "update");
	sendEvent(lampEvent(true), "update");
	assert.strictEqual(updates, 1, "the light has to be heard right after its device sent the list");
	assert.strictEqual(bridge.resources["dev-1"].services.light["light-1"].on.on, true);

	// A SERVICE MAY BE NEW, SO THE RESOURCES ARE READ ONCE MORE
	t.mock.timers.tick(5000);
	await flush();
	assert.strictEqual(reads, 1);
	t.mock.timers.tick(500);
});

test('events: the update check of the bridge is a known resource and re-reads nothing', async function(t)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1765000000000 });
	const bridge = newBridge();
	const sendEvent = listenToEvents(t, bridge);

	bridge.resources = await API.processResources([
		{ id: "dev-b", type: "device", services: [ { rid: "bri-1", rtype: "bridge" } ] },
		{ id: "bri-1", type: "bridge", owner: { rid: "dev-b", rtype: "device" } },
		{ id: "upd-1", type: "device_software_update", owner: { rid: "bri-1", rtype: "bridge" }, state: "no_update", last_checked: "2026-12-14T18:24:00" }
	]);
	t.mock.timers.tick(61000);
	let reads = 0;
	bridge.getAllResources = function() { reads += 1; return Promise.resolve([]); };

	sendEvent([ { id: "upd-1", type: "device_software_update", owner: { rid: "bri-1", rtype: "bridge" }, last_checked: "2026-12-15T09:12:00" } ], "update");
	assert.strictEqual(bridge.resources["dev-b"].services.device_software_update["upd-1"].last_checked, "2026-12-15T09:12:00");

	t.mock.timers.tick(10000);
	await flush();
	assert.strictEqual(reads, 0);
});
