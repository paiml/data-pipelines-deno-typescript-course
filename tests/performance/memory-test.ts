// Memory Usage and Leak Testing for EU-USA Data Pipeline
// This suite monitors memory consumption and detects potential leaks

import { EurToUsdConverter } from "../../src/converters/currency/eur-to-usd.ts";
import { CacheManager } from "../../src/shared/cache/cache-manager.ts";
import { WorkerPool } from "../../src/shared/workers/worker-pool.ts";
import { MetricsCollector } from "../../src/shared/monitoring/metrics.ts";
import { Result } from "../../src/shared/types/result.ts";

// `gc` exists only under --v8-flags=--expose-gc
type GcGlobal = typeof globalThis & { gc?: () => void };

interface MemorySnapshot {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
}

function getMemoryUsage(): MemorySnapshot {
  return Deno.memoryUsage();
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }

  return `${size.toFixed(2)} ${units[unitIndex]}`;
}

async function runMemoryTest(
  testName: string,
  testFn: () => Promise<void>,
  iterations: number = 100,
) {
  console.log(`\n🧪 ${testName}`);
  console.log("=".repeat(50));

  const initialMemory = getMemoryUsage();
  console.log(`Initial memory: ${formatBytes(initialMemory.heapUsed)}`);

  const snapshots: MemorySnapshot[] = [initialMemory];

  for (let i = 0; i < iterations; i++) {
    await testFn();

    if (i % 10 === 9) { // Sample every 10 iterations
      // Force garbage collection if available
      if (typeof (globalThis as GcGlobal).gc === "function") {
        (globalThis as GcGlobal).gc!();
      }

      const snapshot = getMemoryUsage();
      snapshots.push(snapshot);

      const progress = ((i + 1) / iterations * 100).toFixed(1);
      console.log(`Progress: ${progress}% - Memory: ${formatBytes(snapshot.heapUsed)}`);
    }
  }

  const finalMemory = getMemoryUsage();
  snapshots.push(finalMemory);

  // Analysis
  const memoryGrowth = finalMemory.heapUsed - initialMemory.heapUsed;
  const maxMemory = Math.max(...snapshots.map((s) => s.heapUsed));
  const avgMemory = snapshots.reduce((sum, s) => sum + s.heapUsed, 0) / snapshots.length;

  console.log(`\n📊 Results:`);
  console.log(`Final memory: ${formatBytes(finalMemory.heapUsed)}`);
  console.log(
    `Memory growth: ${formatBytes(memoryGrowth)} (${memoryGrowth > 0 ? "+" : ""}${
      (memoryGrowth / initialMemory.heapUsed * 100).toFixed(2)
    }%)`,
  );
  console.log(`Peak memory: ${formatBytes(maxMemory)}`);
  console.log(`Average memory: ${formatBytes(avgMemory)}`);

  // Check for potential memory leaks
  const leakThreshold = initialMemory.heapUsed * 1.5; // 50% growth threshold
  if (finalMemory.heapUsed > leakThreshold) {
    console.log(`⚠️  Potential memory leak detected! Growth: ${formatBytes(memoryGrowth)}`);
  } else {
    console.log(`✅ Memory usage within acceptable limits`);
  }

  return {
    initial: initialMemory,
    final: finalMemory,
    growth: memoryGrowth,
    max: maxMemory,
    average: avgMemory,
    snapshots,
  };
}

// Test 1: Currency Converter Memory Usage
async function testCurrencyConverterMemory() {
  await runMemoryTest("Currency Converter Memory Test", async () => {
    const converter = new EurToUsdConverter();

    // Process multiple conversions
    const conversions = Array.from({ length: 10 }, () => ({
      amount: Math.random() * 1000,
      currency: "EUR" as const,
    }));

    await Promise.all(conversions.map((c) => converter.convert(c)));
  }, 200);
}

// Test 2: Cache Manager Memory Usage
async function testCacheMemory() {
  await runMemoryTest("Cache Manager Memory Test", async () => {
    const cache = new CacheManager();

    // Add items to cache
    for (let i = 0; i < 50; i++) {
      const key = `test-key-${i}`;
      const value = {
        data: new Array(100).fill(`item-${i}`), // ~100 string items
        timestamp: Date.now(),
        metadata: { processed: true, id: i },
      };
      await cache.set(key, value, 300_000);
    }

    // Access some cached items
    for (let i = 0; i < 25; i++) {
      await cache.get(`test-key-${i}`);
    }

    // Clear some items to test cleanup
    if (Math.random() > 0.8) {
      await cache.clear();
    }
  }, 150);
}

// Test 3: Worker Pool Memory Usage
async function testWorkerPoolMemory() {
  await runMemoryTest("Worker Pool Memory Test", async () => {
    const pool = new WorkerPool({ maxWorkers: 2 });

    // No worker script ships with the repo, so exercise the pool bookkeeping
    // and some allocation-heavy work around it.
    const largeArray = new Array(1000).fill(0).map(() => Math.random());
    const total = largeArray.reduce((sum, val) => sum + val, 0);
    if (total < 0) throw new Error("Unexpected result");

    pool.getStats();
    pool.terminate();
  }, 50);
}

// Test 4: Metrics Collection Memory Usage
async function testMetricsMemory() {
  await runMemoryTest("Performance Metrics Memory Test", async () => {
    const metrics = new MetricsCollector();

    // Generate metric data
    for (let i = 0; i < 100; i++) {
      metrics.incrementCounter("requests_total", 1, { route: "memory-test" });

      // Simulate processing time
      await new Promise((resolve) => setTimeout(resolve, 1));

      metrics.observeHistogram("request_duration_ms", Math.random() * 100);

      if (i % 5 === 0) {
        metrics.incrementCounter("cache_hits_total");
      } else if (i % 7 === 0) {
        metrics.incrementCounter("cache_misses_total");
      }

      if (i % 20 === 0) {
        metrics.incrementCounter("errors_total", 1, { error: "test-error" });
      }
    }

    // Export metrics (creates string data)
    metrics.exportPrometheus();
  }, 100);
}

// Test 5: Large Data Processing Memory Usage
async function testLargeDataProcessing() {
  await runMemoryTest("Large Data Processing Memory Test", async () => {
    const converter = new EurToUsdConverter();

    // Create large batch of conversions
    const largeBatch = Array.from({ length: 100 }, () => ({
      amount: Math.random() * 10000,
      currency: "EUR" as const,
    }));

    // Process batch
    const results = await Promise.all(
      largeBatch.map((item) => converter.convert(item)),
    );

    // Ensure results aren't optimized away
    const totalAmount = results
      .map((r) => Result.isOk(r) ? r.value.amount : 0)
      .reduce((sum, amount) => sum + amount, 0);

    if (totalAmount < 0) {
      throw new Error("Unexpected result"); // Prevent optimization
    }
  }, 50);
}

// Test 6: Long-running Process Memory Usage
async function testLongRunningProcess() {
  console.log(`\n🧪 Long-running Process Memory Test`);
  console.log("=".repeat(50));
  console.log("This test runs for 2 minutes to detect memory leaks over time...");

  const startTime = Date.now();
  const duration = 2 * 60 * 1000; // 2 minutes
  const snapshots: { time: number; memory: MemorySnapshot }[] = [];

  const initialMemory = getMemoryUsage();
  snapshots.push({ time: 0, memory: initialMemory });

  const converter = new EurToUsdConverter();
  const cache = new CacheManager();
  const metrics = new MetricsCollector();

  while (Date.now() - startTime < duration) {
    // Simulate regular application activity
    await converter.convert({ amount: Math.random() * 1000, currency: "EUR" });

    await cache.set(`key-${Date.now()}`, { data: Math.random() }, 300_000);

    if (Math.random() > 0.7) {
      await cache.get(`key-${Date.now() - 1000}`);
    }

    metrics.incrementCounter("requests_total", 1, { route: "long-running-test" });
    metrics.observeHistogram("request_duration_ms", Math.random() * 50);

    // Sample memory every 10 seconds
    const elapsed = Date.now() - startTime;
    if (elapsed % 10000 < 50) { // Close to 10 second intervals
      if (typeof (globalThis as GcGlobal).gc === "function") {
        (globalThis as GcGlobal).gc!();
      }

      const currentMemory = getMemoryUsage();
      snapshots.push({ time: elapsed, memory: currentMemory });

      const minutes = Math.floor(elapsed / 60000);
      const seconds = Math.floor((elapsed % 60000) / 1000);
      console.log(
        `${minutes}:${seconds.toString().padStart(2, "0")} - Memory: ${
          formatBytes(currentMemory.heapUsed)
        }`,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 50)); // 50ms intervals
  }

  const finalMemory = getMemoryUsage();
  const memoryGrowth = finalMemory.heapUsed - initialMemory.heapUsed;
  const growthRate = memoryGrowth / (duration / 1000); // bytes per second

  console.log(`\n📊 Long-running Process Results:`);
  console.log(`Initial memory: ${formatBytes(initialMemory.heapUsed)}`);
  console.log(`Final memory: ${formatBytes(finalMemory.heapUsed)}`);
  console.log(`Total growth: ${formatBytes(memoryGrowth)}`);
  console.log(`Growth rate: ${formatBytes(growthRate)}/second`);

  if (growthRate > 1024) { // More than 1KB/second growth
    console.log(`⚠️  High memory growth rate detected!`);
  } else {
    console.log(`✅ Memory growth rate within acceptable limits`);
  }
}

// Main execution
async function runAllMemoryTests() {
  console.log("🧠 Memory Usage and Leak Testing Suite");
  console.log("=====================================");

  try {
    await testCurrencyConverterMemory();
    await testCacheMemory();
    await testWorkerPoolMemory();
    await testMetricsMemory();
    await testLargeDataProcessing();
    await testLongRunningProcess();

    console.log(`\n✅ All memory tests completed successfully`);
    console.log(`\n💡 Tips for running memory tests:`);
    console.log(`   - Run with --v8-flags=--expose-gc to enable garbage collection`);
    console.log(`   - Use external memory profiling tools for detailed analysis`);
    console.log(`   - Monitor RSS memory in production environments`);
  } catch (error) {
    console.error("❌ Memory test failed:", error);
    Deno.exit(1);
  }
}

// Run tests if this file is executed directly
if (import.meta.main) {
  await runAllMemoryTests();
}
