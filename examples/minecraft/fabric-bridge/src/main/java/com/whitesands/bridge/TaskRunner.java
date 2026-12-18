package com.whitesands.bridge;

import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;

import java.util.concurrent.CompletableFuture;

/**
 * Runs one long action (walk, dig, eat) at a time on the client thread, one step per game tick.
 * A new action cancels the one in progress.
 */
final class TaskRunner {
	/** One step per tick. Return a result when finished, null to keep going; throw to fail. */
	interface Task {
		JsonObject tick(Minecraft mc) throws Exception;

		default void cancel(Minecraft mc) {}
	}

	private record Running(Task task, CompletableFuture<JsonObject> done, long deadline) {}

	private volatile Running current;
	private volatile Running pending;

	CompletableFuture<JsonObject> submit(Task task, long timeoutMs) {
		CompletableFuture<JsonObject> done = new CompletableFuture<>();
		pending = new Running(task, done, System.currentTimeMillis() + timeoutMs);
		return done;
	}

	void tick(Minecraft mc) {
		Running next = pending;
		if (next != null) {
			pending = null;
			finish(mc, current, null, new IllegalStateException("Replaced by a newer action"));
			current = next;
		}
		Running run = current;
		if (run == null) return;
		if (mc.player == null || mc.level == null) {
			finish(mc, run, null, new IllegalStateException("Not in a world"));
			return;
		}
		if (System.currentTimeMillis() > run.deadline) {
			finish(mc, run, null, new IllegalStateException("Took too long and gave up"));
			return;
		}
		try {
			JsonObject result = run.task.tick(mc);
			if (result != null) finish(mc, run, result, null);
		} catch (Exception e) {
			finish(mc, run, null, e);
		}
	}

	private void finish(Minecraft mc, Running run, JsonObject result, Exception error) {
		if (run == null) return;
		if (current == run) current = null;
		try {
			run.task.cancel(mc);
		} catch (Exception ignored) {
		}
		Controls.release(mc);
		if (error != null) run.done.completeExceptionally(error);
		else run.done.complete(result);
	}
}
