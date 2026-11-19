import { Result } from "../shared/types/result.ts";
import { Converter } from "../shared/types/converter.ts";
import { CacheManager } from "../shared/cache/cache-manager.ts";
import { MetricsCollector } from "../shared/monitoring/metrics.ts";
import { CircuitBreaker } from "../shared/resilience/circuit-breaker.ts";
import { RetryPolicy } from "../shared/resilience/retry-policy.ts";
import { DeadLetterQueue } from "../shared/resilience/dead-letter-queue.ts";

// Import all converters
import { EurToUsdConverter } from "../converters/currency/eur-to-usd.ts";
import { MetricToImperialConverter } from "../converters/units/metric-to-imperial.ts";
import { EuToUsaDateConverter } from "../converters/dates/eu-to-usa-date.ts";
import { EuToUsaNumberConverter } from "../converters/formats/eu-to-usa-number.ts";
import { EuToUsaAddressConverter } from "../converters/addresses/eu-to-usa-address.ts";
import { EuToUsaPhoneConverter } from "../converters/phone/eu-to-usa-phone.ts";
import { VatToSalesTaxConverter } from "../converters/tax/vat-to-sales-tax.ts";
import { GdprToCcpaConverter } from "../converters/privacy/gdpr-to-ccpa.ts";

/** Long unit names that records may carry, mapped to the converter symbols */
const UNIT_ALIASES: Record<string, string> = {
  millimeter: "mm",
  millimeters: "mm",
  centimeter: "cm",
  centimeters: "cm",
  meter: "m",
  meters: "m",
  kilometer: "km",
  kilometers: "km",
  gram: "g",
  grams: "g",
  kilogram: "kg",
  kilograms: "kg",
  tonne: "t",
  tonnes: "t",
  milliliter: "ml",
  milliliters: "ml",
  liter: "l",
  liters: "l",
  celsius: "°C",
  c: "°C",
};

/**
 * Pipeline stage configuration
 */
export interface PipelineStage {
  name: string;
  converter: Converter<any, any>;
  required: boolean;
  parallel?: boolean;
  timeout?: number;
  retryPolicy?: RetryPolicy;
}

/**
 * Pipeline configuration
 */
export interface PipelineConfig {
  name: string;
  stages: PipelineStage[];
  enableCache?: boolean;
  enableMetrics?: boolean;
  enableCircuitBreaker?: boolean;
  enableDeadLetterQueue?: boolean;
  parallelism?: number;
  timeout?: number;
}

/**
 * Pipeline execution result
 */
export interface PipelineResult {
  id: string;
  name: string;
  startTime: number;
  endTime: number;
  duration: number;
  stages: StageResult[];
  success: boolean;
  errors: string[];
}

/**
 * Individual stage result
 */
export interface StageResult {
  name: string;
  success: boolean;
  duration: number;
  input: any;
  output?: any;
  error?: string;
  cached?: boolean;
  retries?: number;
}

/**
 * EU to USA data record
 */
export interface EUDataRecord {
  id: string;
  currency?: { amount: number };
  measurements?: Array<{ value: number; unit: string }>;
  dates?: string[];
  numbers?: string[];
  address?: {
    street: string;
    houseNumber: string;
    postalCode: string;
    city: string;
    country: string;
  };
  phone?: string;
  vat?: {
    amount: number;
    rate: number;
    country: string;
  };
  privacy?: {
    requestType: "access" | "deletion" | "portability" | "rectification";
    dataCategories: string[];
    purposes: string[];
  };
}

/**
 * USA data record after conversion
 */
export interface USADataRecord {
  id: string;
  currency?: { amount: number; currency: string };
  measurements?: Array<{ value: number; unit: string }>;
  dates?: string[];
  numbers?: string[];
  address?: {
    streetNumber: string;
    streetName: string;
    city: string;
    state: string;
    zipCode: string;
  };
  phone?: string;
  salesTax?: {
    subtotal: number;
    taxAmount: number;
    total: number;
    state: string;
  };
  privacy?: {
    requestType: string;
    rights: string[];
    disclosures: string[];
  };
}

/**
 * Main pipeline orchestrator for EU to USA data conversion
 */
export class PipelineOrchestrator {
  private cache: CacheManager;
  private metrics: MetricsCollector;
  private circuitBreakers: Map<string, CircuitBreaker>;
  private deadLetterQueue: DeadLetterQueue;
  private converters: Map<string, Converter<any, any>>;

  constructor(private config: PipelineConfig) {
    this.cache = new CacheManager();
    this.metrics = new MetricsCollector();
    this.circuitBreakers = new Map();
    this.deadLetterQueue = new DeadLetterQueue("pipeline-" + config.name);
    this.converters = new Map();

    this.initializeConverters();
    this.initializeCircuitBreakers();
  }

  /**
   * Initialize all converters
   */
  private initializeConverters(): void {
    this.converters.set("currency", new EurToUsdConverter());
    this.converters.set("units", new MetricToImperialConverter());
    this.converters.set("dates", new EuToUsaDateConverter());
    this.converters.set("numbers", new EuToUsaNumberConverter());
    this.converters.set("address", new EuToUsaAddressConverter());
    this.converters.set("phone", new EuToUsaPhoneConverter());
    this.converters.set("tax", new VatToSalesTaxConverter());
    this.converters.set("privacy", new GdprToCcpaConverter());
  }

  /**
   * Initialize circuit breakers for each stage
   */
  private initializeCircuitBreakers(): void {
    if (!this.config.enableCircuitBreaker) return;

    for (const stage of this.config.stages) {
      this.circuitBreakers.set(
        stage.name,
        new CircuitBreaker(stage.name, {
          failureThreshold: 5,
          timeout: 60000,
          successThreshold: 3,
          volumeThreshold: 5,
        }),
      );
    }
  }

  /**
   * Process a single EU data record through the pipeline
   */
  async processRecord(record: EUDataRecord): Promise<Result<USADataRecord, string>> {
    const pipelineId = `pipeline-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const startTime = Date.now();
    const stageResults: StageResult[] = [];
    const errors: string[] = [];

    try {
      // Start pipeline metrics
      if (this.config.enableMetrics) {
        this.metrics.incrementCounter("pipeline_requests_total", 1, { pipeline: this.config.name });
      }

      // Convert the record
      const usaRecord: USADataRecord = { id: record.id };

      // Process each stage
      for (const stage of this.config.stages) {
        const stageResult = await this.processStage(stage, record, usaRecord);
        stageResults.push(stageResult);

        if (!stageResult.success && stage.required) {
          errors.push(`Stage ${stage.name} failed: ${stageResult.error}`);

          if (this.config.enableDeadLetterQueue) {
            await this.deadLetterQueue.add({
              payload: record,
              error: new Error(stageResult.error || "Unknown error"),
              originalQueue: this.config.name,
              attemptCount: 0,
              maxAttempts: 3,
              metadata: { pipelineId },
            });
          }

          return Result.err(`Pipeline failed at stage ${stage.name}: ${stageResult.error}`);
        }
      }

      const endTime = Date.now();
      const duration = endTime - startTime;

      // Record success metrics
      if (this.config.enableMetrics) {
        this.metrics.incrementCounter("pipeline_success_total", 1, { pipeline: this.config.name });
        this.metrics.observeHistogram("pipeline_duration_ms", duration, {
          pipeline: this.config.name,
        });
      }

      // Create pipeline result
      const pipelineResult: PipelineResult = {
        id: pipelineId,
        name: this.config.name,
        startTime,
        endTime,
        duration,
        stages: stageResults,
        success: true,
        errors,
      };

      // Cache successful result
      if (this.config.enableCache) {
        const cacheKey = `pipeline:${this.config.name}:${record.id}`;
        await this.cache.set(cacheKey, pipelineResult, 300_000);
      }

      return Result.ok(usaRecord);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      if (this.config.enableMetrics) {
        this.metrics.incrementCounter("pipeline_errors_total", 1, { error: errorMessage });
      }

      return Result.err(`Pipeline execution failed: ${errorMessage}`);
    }
  }

  /**
   * Process a single pipeline stage
   */
  private async processStage(
    stage: PipelineStage,
    euRecord: EUDataRecord,
    usaRecord: USADataRecord,
  ): Promise<StageResult> {
    const startTime = Date.now();

    try {
      // Check cache
      if (this.config.enableCache) {
        const cacheKey = `stage:${stage.name}:${euRecord.id}`;
        const cachedResult = await this.cache.get(cacheKey);
        const cached = Result.isOk(cachedResult) ? cachedResult.value : null;
        if (cached) {
          for (const out of Array.isArray(cached) ? cached : [cached]) {
            this.applyStageOutput(stage.name, usaRecord, out);
          }
          if (this.config.enableMetrics) {
            this.metrics.incrementCounter("cache_hits_total", 1, { stage: stage.name });
          }
          return {
            name: stage.name,
            success: true,
            duration: Date.now() - startTime,
            input: this.getStageInputs(stage.name, euRecord),
            output: cached,
            cached: true,
          };
        }
      }

      // Get circuit breaker if enabled
      const circuitBreaker = this.config.enableCircuitBreaker
        ? this.circuitBreakers.get(stage.name)
        : undefined;

      // Execute stage with resilience patterns
      const executeStage = async () => {
        const inputs = this.getStageInputs(stage.name, euRecord);
        if (inputs.length === 0) {
          return { skipped: true };
        }

        const outputs: any[] = [];
        for (const input of inputs) {
          const result = await stage.converter.convert(input);
          if (!Result.isOk(result)) throw result.error;
          outputs.push(result.value);
        }
        for (const out of outputs) {
          this.applyStageOutput(stage.name, usaRecord, out);
        }
        return outputs;
      };

      let output: any;
      let retries = 0;

      if (circuitBreaker) {
        const guarded = await circuitBreaker.execute(executeStage);
        if (!Result.isOk(guarded)) throw guarded.error;
        output = guarded.value;
      } else if (stage.retryPolicy) {
        const retryResult = await stage.retryPolicy.execute(executeStage);
        if (!Result.isOk(retryResult)) throw retryResult.error;
        output = retryResult.value;
        retries = stage.retryPolicy.getMetrics().totalAttempts - 1;
      } else {
        output = await executeStage();
      }

      // Skip if no input data
      if (output?.skipped) {
        return {
          name: stage.name,
          success: true,
          duration: Date.now() - startTime,
          input: null,
          output: null,
        };
      }

      // Cache successful result
      if (this.config.enableCache) {
        const cacheKey = `stage:${stage.name}:${euRecord.id}`;
        await this.cache.set(cacheKey, output, 300_000);
      }

      return {
        name: stage.name,
        success: true,
        duration: Date.now() - startTime,
        input: this.getStageInputs(stage.name, euRecord),
        output,
        retries,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      if (this.config.enableMetrics) {
        this.metrics.incrementCounter("stage_errors_total", 1, { stage: stage.name });
      }

      return {
        name: stage.name,
        success: false,
        duration: Date.now() - startTime,
        input: this.getStageInputs(stage.name, euRecord),
        error: errorMessage,
      };
    }
  }

  /**
   * Get input data for a specific stage
   */
  /**
   * All converter inputs for a stage: list-valued fields yield one input per item
   */
  private getStageInputs(stageName: string, record: EUDataRecord): any[] {
    switch (stageName) {
      case "units":
        return (record.measurements ?? []).map((m) => ({
          ...m,
          unit: UNIT_ALIASES[m.unit.toLowerCase()] ?? m.unit,
        }));
      case "dates":
        return (record.dates ?? []).map((date) => ({ date }));
      case "numbers":
        return (record.numbers ?? []).map((value) => ({ value }));
      default: {
        const input = this.getStageInput(stageName, record);
        return input ? [input] : [];
      }
    }
  }

  private getStageInput(stageName: string, record: EUDataRecord): any {
    switch (stageName) {
      case "currency":
        return record.currency ? { amount: record.currency.amount, currency: "EUR" } : null;
      case "address":
        return record.address;
      case "phone":
        return record.phone ? this.parsePhone(record.phone) : null;
      case "tax":
        return record.vat
          ? {
            amount: record.vat.amount,
            // Records carry the rate as a fraction (0.19); the converter wants a percentage.
            vatRate: record.vat.rate <= 1 ? record.vat.rate * 100 : record.vat.rate,
            country: record.vat.country,
          }
          : null;
      case "privacy":
        return record.privacy
          ? {
            requestType: record.privacy.requestType === "deletion"
              ? "erasure"
              : record.privacy.requestType,
            personalDataCategories: record.privacy.dataCategories,
            legalBasis: "consent",
            consentGiven: true,
            consentWithdrawable: true,
            dataProcessingPurposes: record.privacy.purposes,
            crossBorderTransfers: false,
            automatedDecisionMaking: false,
            rightToObject: true,
          }
          : null;
      default:
        // Custom stage: hand the whole record to its converter
        return record;
    }
  }

  /**
   * Split an international number such as "+49 30 12345678" into country code and number
   */
  private parsePhone(phone: string): { countryCode: string; number: string } | null {
    const match = phone.match(/^\+(\d{1,3})[\s-]*(.+)$/);
    return match ? { countryCode: match[1], number: match[2] } : null;
  }

  /**
   * Apply stage output to USA record
   */
  private applyStageOutput(stageName: string, record: USADataRecord, output: any): void {
    switch (stageName) {
      case "currency":
        record.currency = { amount: output.amount, currency: output.currency };
        break;
      case "units":
        if (!record.measurements) record.measurements = [];
        record.measurements.push({ value: output.value, unit: output.unit });
        break;
      case "dates":
        if (!record.dates) record.dates = [];
        record.dates.push(output.date);
        break;
      case "numbers":
        if (!record.numbers) record.numbers = [];
        record.numbers.push(output.value);
        break;
      case "address":
        record.address = output;
        break;
      case "phone":
        record.phone = output.formatted;
        break;
      case "tax":
        record.salesTax = output;
        break;
      case "privacy":
        record.privacy = {
          requestType: output.requestType,
          rights: output.personalInfoCategories,
          disclosures: output.businessPurposes,
        };
        break;
    }
  }

  /**
   * Process multiple records in batch
   */
  async processBatch(
    records: EUDataRecord[],
  ): Promise<Result<USADataRecord[], string>> {
    const results: USADataRecord[] = [];
    const errors: string[] = [];

    try {
      // Process in bounded parallel chunks when parallelism is configured
      const width = this.config.parallelism ?? 1;
      if (width > 1) {
        const batchResults: Result<USADataRecord, string>[] = [];
        for (let i = 0; i < records.length; i += width) {
          const chunk = records.slice(i, i + width);
          batchResults.push(...await Promise.all(chunk.map((r) => this.processRecord(r))));
        }

        for (const result of batchResults) {
          if (Result.isOk(result)) {
            results.push(result.value);
          } else {
            errors.push(result.error);
          }
        }
      } else {
        // Process sequentially
        for (const record of records) {
          const result = await this.processRecord(record);
          if (Result.isOk(result)) {
            results.push(result.value);
          } else {
            errors.push(result.error);
          }
        }
      }

      if (errors.length > 0) {
        return Result.err(`Batch processing had ${errors.length} errors: ${errors.join(", ")}`);
      }

      return Result.ok(results);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      return Result.err(`Batch processing failed: ${errorMessage}`);
    }
  }

  /**
   * Process failed messages from dead letter queue
   */
  async processDeadLetterQueue(): Promise<void> {
    if (!this.config.enableDeadLetterQueue) {
      return;
    }

    const entries = await this.deadLetterQueue.getRetryableEntries();
    if (!Result.isOk(entries)) return;

    for (const entry of entries.value.slice(0, 10)) {
      const result = await this.processRecord(entry.payload as EUDataRecord);

      if (Result.isOk(result)) {
        await this.deadLetterQueue.remove(entry.id);
      } else {
        entry.attemptCount++;
        entry.error = new Error(result.error);
      }
    }
  }

  /**
   * Get pipeline metrics
   */
  async getMetrics(): Promise<any> {
    const cacheStats = await this.cache.getStats();
    const stats = Result.isOk(cacheStats) ? cacheStats.value : undefined;
    const dlq = this.config.enableDeadLetterQueue
      ? await this.deadLetterQueue.getStats()
      : undefined;
    const dlqStats = dlq && Result.isOk(dlq) ? dlq.value : undefined;
    const dlqEntries = this.config.enableDeadLetterQueue
      ? await this.deadLetterQueue.listEntries()
      : undefined;
    const oldestEntry = dlqEntries && Result.isOk(dlqEntries)
      ? [...dlqEntries.value].sort((a, b) => a.timestamp - b.timestamp)[0]
      : undefined;
    return {
      cache: {
        size: stats?.size ?? 0,
        stats,
      },
      metrics: this.config.enableMetrics ? this.metrics.exportPrometheus() : null,
      circuitBreakers: this.config.enableCircuitBreaker
        ? Array.from(this.circuitBreakers.entries()).map(([name, cb]) => ({
          name,
          state: cb.getMetrics().state,
          metrics: cb.getMetrics(),
        }))
        : null,
      deadLetterQueue: this.config.enableDeadLetterQueue
        ? {
          size: dlqStats?.totalEntries ?? 0,
          oldest: oldestEntry
            ? {
              id: oldestEntry.id,
              retries: oldestEntry.attemptCount,
              lastError: oldestEntry.error.message,
              ageMs: dlqStats?.oldestEntryAge,
            }
            : undefined,
        }
        : null,
    };
  }

  /**
   * Cleanup resources
   */
  async cleanup(): Promise<void> {
    await this.cache.clear();
    await this.deadLetterQueue.close();

    // Reset circuit breakers
    for (const cb of this.circuitBreakers.values()) {
      cb.reset();
    }
  }
}

/**
 * Create a default pipeline with all converters
 */
export function createDefaultPipeline(): PipelineOrchestrator {
  const retryPolicy = new RetryPolicy("default-retry", {
    strategy: "exponential",
    maxAttempts: 3,
    initialDelay: 100,
  });

  const config: PipelineConfig = {
    name: "eu-to-usa-complete",
    stages: [
      {
        name: "currency",
        converter: new EurToUsdConverter(),
        required: false,
        retryPolicy,
      },
      {
        name: "units",
        converter: new MetricToImperialConverter(),
        required: false,
      },
      {
        name: "dates",
        converter: new EuToUsaDateConverter(),
        required: false,
      },
      {
        name: "numbers",
        converter: new EuToUsaNumberConverter(),
        required: false,
      },
      {
        name: "address",
        converter: new EuToUsaAddressConverter(),
        required: false,
        retryPolicy,
      },
      {
        name: "phone",
        converter: new EuToUsaPhoneConverter(),
        required: false,
      },
      {
        name: "tax",
        converter: new VatToSalesTaxConverter(),
        required: false,
        retryPolicy,
      },
      {
        name: "privacy",
        converter: new GdprToCcpaConverter(),
        required: false,
      },
    ],
    enableCache: true,
    enableMetrics: true,
    enableCircuitBreaker: true,
    enableDeadLetterQueue: true,
    parallelism: 4,
    timeout: 30000,
  };

  return new PipelineOrchestrator(config);
}
