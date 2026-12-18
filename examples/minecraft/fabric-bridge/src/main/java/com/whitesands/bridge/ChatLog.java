package com.whitesands.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import java.util.ArrayDeque;
import java.util.Deque;

/** The last 50 chat messages, numbered so the Node side can ask for "everything after N". */
final class ChatLog {
	private record Line(long id, String from, String text) {}

	private final Deque<Line> lines = new ArrayDeque<>();
	private long nextId = 1;

	synchronized void add(String from, String text) {
		lines.addLast(new Line(nextId++, from, text));
		while (lines.size() > 50) lines.removeFirst();
	}

	synchronized JsonArray since(long afterId) {
		JsonArray out = new JsonArray();
		for (Line line : lines) {
			if (line.id <= afterId) continue;
			JsonObject o = new JsonObject();
			o.addProperty("id", line.id);
			o.addProperty("from", line.from);
			o.addProperty("text", line.text);
			out.add(o);
		}
		return out;
	}
}
