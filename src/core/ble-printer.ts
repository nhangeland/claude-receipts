import type {
  Characteristic,
  Noble,
  Peripheral,
} from "@stoprocent/noble";

const DEFAULT_SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_CHUNK_SIZE = 20;
const DEFAULT_WRITE_DELAY_MS = 2;
const WRITE_DRAIN_DELAY_MS = 250;
const DISCONNECT_TIMEOUT_MS = 2_000;

type BleGattSelection =
  | { kind: "automatic" }
  | {
      kind: "characteristic";
      characteristicUuid: string;
      serviceUuid?: string;
    };

interface BlePrinterOptions {
  target: string;
  gatt: BleGattSelection;
  chunkSize: number;
  writeDelayMs: number;
  scanTimeoutMs: number;
}

function parsePositiveInteger(
  value: string | null,
  name: string,
  fallback: number,
): number {
  if (value === null) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`BLE ${name} must be a positive integer`);
  }

  return parsed;
}

function parseNonNegativeInteger(
  value: string | null,
  name: string,
  fallback: number,
): number {
  if (value === null) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`BLE ${name} must be a non-negative integer`);
  }

  return parsed;
}

function normalizeUuid(uuid: string): string {
  return uuid.replaceAll("-", "").toLowerCase();
}

function parseBlePrinterOptions(spec: string): BlePrinterOptions {
  const url = new URL(spec);
  const target = decodeURIComponent(`${url.hostname}${url.pathname}`);

  if (!target) {
    throw new Error("BLE printer name or device ID is required");
  }

  const service = url.searchParams.get("service");
  const characteristic = url.searchParams.get("characteristic");

  if (service !== null && characteristic === null) {
    throw new Error(
      "BLE characteristic is required when a service UUID is specified",
    );
  }

  return {
    target,
    gatt:
      characteristic === null
        ? { kind: "automatic" }
        : {
            kind: "characteristic",
            characteristicUuid: normalizeUuid(characteristic),
            serviceUuid: service === null ? undefined : normalizeUuid(service),
          },
    chunkSize: parsePositiveInteger(
      url.searchParams.get("chunkSize"),
      "chunkSize",
      DEFAULT_CHUNK_SIZE,
    ),
    writeDelayMs: parseNonNegativeInteger(
      url.searchParams.get("delayMs"),
      "delayMs",
      DEFAULT_WRITE_DELAY_MS,
    ),
    scanTimeoutMs: parsePositiveInteger(
      url.searchParams.get("timeoutMs"),
      "timeoutMs",
      DEFAULT_SCAN_TIMEOUT_MS,
    ),
  };
}

function matchesTarget(peripheral: Peripheral, target: string): boolean {
  const normalizedTarget = target.toLowerCase();
  return (
    peripheral.id.toLowerCase() === normalizedTarget ||
    peripheral.address.toLowerCase() === normalizedTarget ||
    peripheral.advertisement.localName?.toLowerCase() === normalizedTarget
  );
}

interface PeripheralSearch {
  promise: Promise<Peripheral>;
  cancel: () => void;
}

function findPeripheral(
  noble: Noble,
  target: string,
  timeoutMs: number,
): PeripheralSearch {
  let cancel = (): void => {};
  const promise = new Promise<Peripheral>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timeout);
      noble.removeListener("discover", onDiscover);
    };

    const onDiscover = (peripheral: Peripheral): void => {
      if (matchesTarget(peripheral, target)) {
        cleanup();
        resolve(peripheral);
      }
    };

    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(`BLE printer "${target}" not found within ${timeoutMs} ms`),
      );
    }, timeoutMs);

    cancel = cleanup;
    noble.on("discover", onDiscover);
  });

  return { promise, cancel };
}

function selectWritableCharacteristic(
  characteristics: Characteristic[],
  requestedUuid?: string,
): Characteristic {
  const candidates = requestedUuid
    ? characteristics.filter((item) => item.uuid === requestedUuid)
    : characteristics;

  const characteristic =
    candidates.find((item) =>
      item.properties.includes("writeWithoutResponse"),
    ) ?? candidates.find((item) => item.properties.includes("write"));

  if (!characteristic) {
    const suffix = requestedUuid ? ` "${requestedUuid}"` : "";
    throw new Error(`BLE printer has no writable characteristic${suffix}`);
  }

  return characteristic;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function disconnect(peripheral: Peripheral): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, DISCONNECT_TIMEOUT_MS);
  });

  await Promise.race([
    peripheral.disconnectAsync().catch(() => undefined),
    timeoutPromise,
  ]);

  if (timeout !== undefined) {
    clearTimeout(timeout);
  }
}

export async function sendViaBle(buffer: Buffer, spec: string): Promise<void> {
  const options = parseBlePrinterOptions(spec);
  const { default: noble } = await import("@stoprocent/noble");

  try {
    await noble.waitForPoweredOnAsync(options.scanTimeoutMs);

    let peripheral: Peripheral | undefined;
    let scanning = false;
    const search = findPeripheral(
      noble,
      options.target,
      options.scanTimeoutMs,
    );
    try {
      await noble.startScanningAsync([], false);
      scanning = true;
      peripheral = await search.promise;
    } finally {
      search.cancel();
      if (scanning) {
        await noble.stopScanningAsync();
      }
    }

    await peripheral.connectAsync();

    try {
      const discovery =
        options.gatt.kind === "characteristic" && options.gatt.serviceUuid
          ? await peripheral.discoverSomeServicesAndCharacteristicsAsync(
              [options.gatt.serviceUuid],
              [options.gatt.characteristicUuid],
            )
          : await peripheral.discoverAllServicesAndCharacteristicsAsync();

      const characteristic = selectWritableCharacteristic(
        discovery.characteristics,
        options.gatt.kind === "characteristic"
          ? options.gatt.characteristicUuid
          : undefined,
      );
      const withoutResponse = characteristic.properties.includes(
        "writeWithoutResponse",
      );

      for (let offset = 0; offset < buffer.length; offset += options.chunkSize) {
        const chunk = buffer.subarray(offset, offset + options.chunkSize);
        await characteristic.writeAsync(chunk, withoutResponse);

        if (withoutResponse && options.writeDelayMs > 0) {
          await wait(options.writeDelayMs);
        }
      }

      if (withoutResponse) {
        await wait(WRITE_DRAIN_DELAY_MS);
      }
    } finally {
      await disconnect(peripheral);
    }
  } finally {
    noble.stop();
  }
}
