import chalk from "chalk";
import type { Peripheral } from "@stoprocent/noble";

const DEFAULT_SCAN_SECONDS = 10;
const MAX_SCAN_SECONDS = 300;

interface PrinterScanOptions {
  duration: unknown;
}

interface BleDevice {
  id: string;
  name: string;
  address: string;
  rssi: number;
  serviceUuids: string[];
}

function parseDuration(value: unknown): number {
  if (typeof value !== "string") {
    return DEFAULT_SCAN_SECONDS;
  }

  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SCAN_SECONDS) {
    throw new Error(
      `Scan duration must be between 1 and ${MAX_SCAN_SECONDS} seconds`,
    );
  }

  return seconds;
}

function toBleDevice(peripheral: Peripheral): BleDevice {
  return {
    id: peripheral.id,
    name: peripheral.advertisement.localName || "(unknown)",
    address: peripheral.address || "(unknown)",
    rssi: peripheral.rssi,
    serviceUuids: peripheral.advertisement.serviceUuids,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printDevices(devices: BleDevice[]): void {
  if (devices.length === 0) {
    console.log(chalk.yellow("No BLE devices found."));
    return;
  }

  const nameWidth = Math.max(
    "NAME".length,
    ...devices.map((device) => device.name.length),
  );
  const rssiWidth = Math.max(
    "RSSI".length,
    ...devices.map((device) => String(device.rssi).length),
  );

  console.log(
    `${"NAME".padEnd(nameWidth)}  ${"RSSI".padStart(rssiWidth)}  ID / ADDRESS  SERVICES`,
  );

  for (const device of devices) {
    const identity =
      device.address === "(unknown)"
        ? device.id
        : `${device.id} / ${device.address}`;
    const services = device.serviceUuids.join(", ") || "-";
    console.log(
      `${device.name.padEnd(nameWidth)}  ` +
        `${String(device.rssi).padStart(rssiWidth)}  ` +
        `${identity}  ${services}`,
    );
  }
}

export class PrintersCommand {
  async scan(options: PrinterScanOptions): Promise<void> {
    try {
      const durationSeconds = parseDuration(options.duration);
      const { default: noble } = await import("@stoprocent/noble");
      const devices = new Map<string, BleDevice>();

      await noble.waitForPoweredOnAsync(durationSeconds * 1_000);

      const onDiscover = (peripheral: Peripheral): void => {
        devices.set(peripheral.id, toBleDevice(peripheral));
      };

      noble.on("discover", onDiscover);
      try {
        await noble.startScanningAsync([], true);
        console.error(`Scan time: ${durationSeconds} seconds`);
        await wait(durationSeconds * 1_000);
      } finally {
        noble.removeListener("discover", onDiscover);
        await noble.stopScanningAsync();
      }

      const sortedDevices = [...devices.values()].sort(
        (left, right) => right.rssi - left.rssi,
      );
      printDevices(sortedDevices);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(chalk.red(`BLE scan failed: ${message}`));
      process.exitCode = 1;
    }
  }
}
