package com.whitesands.bridge;

import net.minecraft.core.BlockPos;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.function.Predicate;

/**
 * Small A* over standable block positions: walk, step up one block (jump), drop up to three.
 * It never breaks or places blocks, and avoids water and lava. Good enough for an NPC in open terrain.
 */
final class PathFinder {
	private static final int MAX_NODES = 8000;
	private static final int[][] DIRS = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {1, -1}, {-1, 1}, {-1, -1}};

	private PathFinder() {}

	static boolean passable(Level level, BlockPos pos) {
		if (!level.isLoaded(pos)) return false;
		BlockState state = level.getBlockState(pos);
		return state.getCollisionShape(level, pos).isEmpty() && state.getFluidState().isEmpty();
	}

	static boolean solid(Level level, BlockPos pos) {
		if (!level.isLoaded(pos)) return false;
		BlockState state = level.getBlockState(pos);
		return !state.getCollisionShape(level, pos).isEmpty();
	}

	static boolean standable(Level level, BlockPos feet) {
		return passable(level, feet) && passable(level, feet.above()) && solid(level, feet.below());
	}

	private record Node(BlockPos pos, double g, double f) {}

	/** Returns the path from start (exclusive) to a goal position (inclusive), or null when none is found. */
	static List<BlockPos> find(Level level, BlockPos start, Predicate<BlockPos> goal, BlockPos towards) {
		if (goal.test(start)) return List.of();
		PriorityQueue<Node> open = new PriorityQueue<>((a, b) -> Double.compare(a.f, b.f));
		Map<BlockPos, BlockPos> cameFrom = new HashMap<>();
		Map<BlockPos, Double> best = new HashMap<>();
		open.add(new Node(start, 0, h(start, towards)));
		best.put(start, 0.0);
		int expanded = 0;
		while (!open.isEmpty() && expanded++ < MAX_NODES) {
			Node cur = open.poll();
			if (cur.g > best.getOrDefault(cur.pos, Double.MAX_VALUE)) continue;
			if (goal.test(cur.pos)) return rebuild(cameFrom, cur.pos);
			for (int[] d : DIRS) {
				boolean diagonal = d[0] != 0 && d[1] != 0;
				if (diagonal && !(clear(level, cur.pos.offset(d[0], 0, 0)) && clear(level, cur.pos.offset(0, 0, d[1])))) continue;
				BlockPos next = step(level, cur.pos, d[0], d[1]);
				if (next == null) continue;
				int dy = next.getY() - cur.pos.getY();
				double cost = (diagonal ? 1.414 : 1.0) + (dy > 0 ? 0.6 : 0) + (dy < 0 ? 0.2 * -dy : 0);
				double g = cur.g + cost;
				if (g < best.getOrDefault(next, Double.MAX_VALUE)) {
					best.put(next, g);
					cameFrom.put(next, cur.pos);
					open.add(new Node(next, g, g + h(next, towards)));
				}
			}
		}
		return null;
	}

	private static boolean clear(Level level, BlockPos feet) {
		return passable(level, feet) && passable(level, feet.above());
	}

	/** Where we end up stepping one block in (dx, dz): same level, one up, or dropping down to three. */
	private static BlockPos step(Level level, BlockPos from, int dx, int dz) {
		BlockPos flat = from.offset(dx, 0, dz);
		if (standable(level, flat)) return flat;
		BlockPos up = flat.above();
		if (standable(level, up) && passable(level, from.above(2))) return up;
		if (!clear(level, flat)) return null;
		for (int drop = 1; drop <= 3; drop++) {
			BlockPos down = flat.below(drop);
			if (standable(level, down)) return down;
			if (!passable(level, down)) return null;
		}
		return null;
	}

	private static double h(BlockPos a, BlockPos b) {
		return Math.sqrt(a.distSqr(b));
	}

	private static List<BlockPos> rebuild(Map<BlockPos, BlockPos> cameFrom, BlockPos end) {
		List<BlockPos> path = new ArrayList<>();
		for (BlockPos p = end; cameFrom.containsKey(p); p = cameFrom.get(p)) path.add(p);
		Collections.reverse(path);
		return path;
	}
}
