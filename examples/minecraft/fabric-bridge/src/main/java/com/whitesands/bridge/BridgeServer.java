package com.whitesands.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.player.AbstractClientPlayer;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.Mob;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.Level;
import net.minecraft.world.phys.Vec3;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Local HTTP API (127.0.0.1 only):
 * GET /state, GET /chat?since=N, GET /drops?radius=R, POST /find, /goto {x,y,z,range,vertical?}, /reach, /dig, /eat, /say, /stop.
 * Reads run on the client thread; actions are queued on {@link TaskRunner} and answer when finished.
 */
final class BridgeServer {
	private static final long ACTION_TIMEOUT_MS = 30_000;
	private final HttpServer http;

	BridgeServer(int port) throws IOException {
		http = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), port), 0);
		http.setExecutor(Executors.newFixedThreadPool(4, r -> {
			Thread t = new Thread(r, "wsi-bridge-http");
			t.setDaemon(true);
			return t;
		}));
		http.createContext("/", this::handle);
	}

	void start() {
		http.start();
	}

	private void handle(HttpExchange ex) throws IOException {
		try {
			String path = ex.getRequestURI().getPath();
			JsonObject body = "POST".equals(ex.getRequestMethod()) ? readJson(ex.getRequestBody()) : new JsonObject();
			Map<String, String> q = query(ex.getRequestURI());
			JsonElement out = switch (path) {
				case "/state" -> onClient(BridgeServer::state);
				case "/chat" -> BridgeClient.CHAT.since(Long.parseLong(q.getOrDefault("since", "0")));
				case "/drops" -> onClient(() -> drops(Double.parseDouble(q.getOrDefault("radius", "6"))));
				case "/find" -> onClient(() -> find(Pattern.compile(body.get("pattern").getAsString()),
					body.get("maxDistance").getAsInt(), body.get("count").getAsInt()));
				case "/goto" -> {
					BlockPos target = pos(body);
					double range = body.has("range") ? body.get("range").getAsDouble() : 1;
					double r2 = Math.max(range, 0.5) * Math.max(range, 0.5);
					double vertical = body.has("vertical") ? body.get("vertical").getAsDouble() : Math.max(range, 1);
					yield act(new Tasks.Walk(p -> horizontal2(p, target) <= r2 && Math.abs(p.getY() - target.getY()) <= vertical, target));
				}
				case "/reach" -> {
					BlockPos target = pos(body);
					Vec3 center = Vec3.atCenterOf(target);
					yield act(new Tasks.Walk(p -> p.getY() <= target.getY() + 1 // stand level with the block, so its drop lands within pickup range
						&& Vec3.atBottomCenterOf(p).add(0, 1.62, 0).distanceTo(center) <= Tasks.REACH && !p.equals(target) && !p.above().equals(target), target));
				}
				case "/dig" -> act(new Tasks.Dig(pos(body)));
				case "/eat" -> act(new Tasks.Eat());
				case "/say" -> onClient(() -> say(body.get("text").getAsString()));
				case "/stop" -> act(mc -> new JsonObject());
				default -> throw new IllegalArgumentException("Unknown endpoint " + path);
			};
			send(ex, 200, out);
		} catch (Exception e) {
			Throwable cause = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
			JsonObject err = new JsonObject();
			err.addProperty("error", cause.getMessage() == null ? cause.toString() : cause.getMessage());
			send(ex, 400, err);
		}
	}

	private static JsonElement act(TaskRunner.Task task) throws Exception {
		CompletableFuture<JsonObject> done = BridgeClient.TASKS.submit(task, ACTION_TIMEOUT_MS);
		return done.get(ACTION_TIMEOUT_MS + 2_000, TimeUnit.MILLISECONDS);
	}

	private static <T> T onClient(Supplier<T> read) throws Exception {
		Minecraft mc = Minecraft.getInstance();
		return mc.submit(() -> {
			if (mc.player == null || mc.level == null) throw new IllegalStateException("Not in a world yet");
			return read.get();
		}).get(5, TimeUnit.SECONDS);
	}

	private static JsonObject state() {
		Minecraft mc = Minecraft.getInstance();
		LocalPlayer me = mc.player;
		Level level = mc.level;
		JsonObject o = new JsonObject();
		o.addProperty("username", me.getName().getString());
		o.add("position", vec(me.position()));
		o.addProperty("health", Math.round(me.getHealth()));
		o.addProperty("food", me.getFoodData().getFoodLevel());
		o.addProperty("timeOfDay", Math.floorMod(level.getOverworldClockTime(), 24000L));

		Map<String, Integer> counts = new LinkedHashMap<>();
		for (int i = 0; i < me.getInventory().getContainerSize(); i++) {
			ItemStack stack = me.getInventory().getItem(i);
			if (!stack.isEmpty()) counts.merge(BuiltInRegistries.ITEM.getKey(stack.getItem()).getPath(), stack.getCount(), Integer::sum);
		}
		JsonArray inv = new JsonArray();
		counts.forEach((name, count) -> {
			JsonObject item = new JsonObject();
			item.addProperty("name", name);
			item.addProperty("count", count);
			inv.add(item);
		});
		o.add("inventory", inv);

		JsonArray players = new JsonArray();
		for (AbstractClientPlayer p : mc.level.players()) {
			if (p == me) continue;
			players.add(seen(p.getName().getString(), p.position(), me.position()));
		}
		o.add("players", players);

		List<Entity> mobs = new ArrayList<>();
		for (Entity e : mc.level.entitiesForRendering()) {
			if (e instanceof Mob && e.distanceTo(me) <= 24) mobs.add(e);
		}
		mobs.sort(Comparator.comparingDouble(e -> e.distanceTo(me)));
		JsonArray mobJson = new JsonArray();
		for (Entity e : mobs) mobJson.add(seen(BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()).getPath(), e.position(), me.position()));
		o.add("mobs", mobJson);
		return o;
	}

	private static JsonArray find(Pattern pattern, int maxDistance, int count) {
		Minecraft mc = Minecraft.getInstance();
		BlockPos origin = mc.player.blockPosition();
		Vec3 here = mc.player.position();
		record Hit(BlockPos pos, String name, double distance) {}
		List<Hit> hits = new ArrayList<>();
		int vertical = Math.min(maxDistance, 16);
		BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
		for (int dx = -maxDistance; dx <= maxDistance; dx++) {
			for (int dz = -maxDistance; dz <= maxDistance; dz++) {
				for (int dy = -vertical; dy <= vertical; dy++) {
					cursor.set(origin.getX() + dx, origin.getY() + dy, origin.getZ() + dz);
					if (!mc.level.isLoaded(cursor)) continue;
					String name = Tasks.name(mc.level.getBlockState(cursor));
					if (!pattern.matcher(name).find()) continue;
					double d = Vec3.atCenterOf(cursor).distanceTo(here);
					if (d <= maxDistance) hits.add(new Hit(cursor.immutable(), name, d));
				}
			}
		}
		hits.sort(Comparator.comparingDouble(Hit::distance));
		JsonArray out = new JsonArray();
		for (Hit h : hits.subList(0, Math.min(count, hits.size()))) {
			JsonObject o = new JsonObject();
			o.addProperty("name", h.name);
			o.add("position", blockPos(h.pos));
			o.addProperty("distance", h.distance);
			out.add(o);
		}
		return out;
	}

	private static JsonArray drops(double radius) {
		Minecraft mc = Minecraft.getInstance();
		JsonArray out = new JsonArray();
		for (Entity e : mc.level.entitiesForRendering()) {
			if (e instanceof ItemEntity && e.distanceTo(mc.player) <= radius) out.add(blockPos(e.blockPosition()));
		}
		return out;
	}

	private static JsonObject say(String text) {
		String clean = text.replaceAll("[\\r\\n]+", " ").trim();
		if (clean.isEmpty()) throw new IllegalArgumentException("Nothing to say");
		if (clean.startsWith("/")) throw new IllegalArgumentException("Commands are not allowed in say()");
		if (clean.length() > 256) clean = clean.substring(0, 256);
		Minecraft.getInstance().getConnection().sendChat(clean);
		JsonObject o = new JsonObject();
		o.addProperty("said", clean);
		return o;
	}

	private static double horizontal2(BlockPos a, BlockPos b) {
		double dx = a.getX() - b.getX(), dz = a.getZ() - b.getZ();
		return dx * dx + dz * dz;
	}

	static JsonObject vec(Vec3 v) {
		JsonObject o = new JsonObject();
		o.addProperty("x", v.x);
		o.addProperty("y", v.y);
		o.addProperty("z", v.z);
		return o;
	}

	private static JsonObject blockPos(BlockPos p) {
		JsonObject o = new JsonObject();
		o.addProperty("x", p.getX());
		o.addProperty("y", p.getY());
		o.addProperty("z", p.getZ());
		return o;
	}

	private static JsonObject seen(String name, Vec3 pos, Vec3 from) {
		JsonObject o = new JsonObject();
		o.addProperty("name", name);
		o.add("position", vec(pos));
		o.addProperty("distance", pos.distanceTo(from));
		return o;
	}

	private static BlockPos pos(JsonObject body) {
		return new BlockPos(body.get("x").getAsInt(), body.get("y").getAsInt(), body.get("z").getAsInt());
	}

	private static JsonObject readJson(InputStream in) throws IOException {
		String s = new String(in.readAllBytes(), StandardCharsets.UTF_8);
		return s.isBlank() ? new JsonObject() : JsonParser.parseString(s).getAsJsonObject();
	}

	private static Map<String, String> query(URI uri) {
		Map<String, String> out = new LinkedHashMap<>();
		String raw = uri.getRawQuery();
		if (raw == null) return out;
		for (String pair : raw.split("&")) {
			int eq = pair.indexOf('=');
			if (eq > 0) out.put(pair.substring(0, eq), java.net.URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8));
		}
		return out;
	}

	private static void send(HttpExchange ex, int status, JsonElement body) throws IOException {
		byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
		ex.getResponseHeaders().set("Content-Type", "application/json");
		ex.sendResponseHeaders(status, bytes.length);
		try (OutputStream os = ex.getResponseBody()) {
			os.write(bytes);
		}
	}
}
