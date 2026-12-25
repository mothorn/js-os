'use strict';

process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RoomRegistry } = require('../../lib/rooms');
const config = require('../../lib/config');

test('when the server is full, a room nobody is in makes way, the longest empty one first', () => {
    const [chats, calls] = [new RoomRegistry('chat'), new RoomRegistry('call')];
    const someone = () => ({ room: null, held: null });
    const rooms = [];
    for (let i = 0; i < config.limits.maxRooms; i++) {
        const registry = i % 2 ? chats : calls;
        const room = registry.create();
        registry.add(room, someone());
        rooms.push({ registry, room });
    }
    assert.equal(chats.create(), null, 'all of them are in use');
    const leave = ({ registry, room }) => registry.remove(room, [...room.clients][0]);
    leave(rooms[7]);
    leave(rooms[2]);
    leave(rooms[9]);
    const back = rooms[7];
    back.registry.add(back.room, someone());   // somebody came back
    assert.ok(chats.create());
    assert.equal(rooms[2].registry.rooms.has(rooms[2].room.code), false);
    assert.equal(rooms[7].registry.rooms.has(rooms[7].room.code), true);
    assert.ok(calls.create());
    assert.equal(rooms[9].registry.rooms.has(rooms[9].room.code), false);
    assert.equal(chats.create(), null);
});
