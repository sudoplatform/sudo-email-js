/**
 * Copyright © 2025 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

export function arrayBufferToString(buf: ArrayBuffer): string {
  return new TextDecoder().decode(buf)
}

export function stringToArrayBuffer(str: string): ArrayBuffer {
  return new TextEncoder().encode(str).buffer
}

export const base64StringToString = (b64: string): string => {
  return new TextDecoder().decode(Buffer.from(b64, 'base64'))
}

/**
 * Base64-encodes the bytes of an `ArrayBuffer`.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let string = ''
  new Uint8Array(buffer).forEach((b) => {
    const x = String.fromCharCode(b)
    string = string + x
  })
  return btoa(string)
}
