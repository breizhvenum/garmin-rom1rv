// Copyright (C) 2026 breizhvenum. Licensed under the GNU GPL v3 (see LICENSE).
import { NativeModules } from 'react-native';

// Bluetooth LE access to a Garmin watch, read-only: see GarminBleModule.kt.
const M: any = NativeModules.GarminBle;

export interface BleCandidate { address: string; name: string; bonded: boolean; garmin: boolean }
export interface BleActivity { index: number; name: string; size: number; date: number }

export const bleAvailable = (): boolean => !!M;
/** Watches already paired with the phone, plus Garmin devices advertising right now. */
export function bleScan(ms: number): Promise<BleCandidate[]> { return M.scan(ms); }
/** Connects and runs the Garmin handshake; resolves when the watch is ready to send files. */
export function bleConnect(address: string): Promise<boolean> { return M.connect(address); }
/** ACTIVITY files on the watch, newest first. */
export function bleList(): Promise<BleActivity[]> { return M.listActivities(); }
/** Copies one file to the app cache and returns its path. */
export function bleDownload(index: number, name: string): Promise<string> { return M.download(index, name); }
export function bleDisconnect(): Promise<boolean> { return M.disconnect(); }
