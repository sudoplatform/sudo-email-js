/**
 * Copyright © 2025 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DecodeError,
  DefaultLogger,
  EncryptionAlgorithm,
  KeyNotFoundError,
  Logger,
  PublicKey,
  PublicKeyFormat,
  SudoKeyManager,
  Buffer as BufferUtil,
  Base64,
} from '@sudoplatform/sudo-common'
import { Mutex } from 'async-mutex'
import { v4 } from 'uuid'
import { InternalError } from '../../../public/errors'
import { arrayBufferToBase64 } from '../../util/buffer'
import { PublicKeyFormatTransformer } from './transformer/publicKeyFormatTransformer'

export enum DeviceKeyWorkerKeyFormat {
  RsaPublicKey = 'RSA_PUBLIC_KEY',
  Spki = 'SPKI',
}
export interface DeviceKey {
  id: string
  algorithm: string
  data: string
  format: DeviceKeyWorkerKeyFormat
}

export enum KeyType {
  KeyPair,
  SymmetricKey,
}

export interface UnsealInput {
  encrypted: string
  keyId: string
  keyType: KeyType
  algorithm?: EncryptionAlgorithm
}

/**
 * Input used to seal a string with a cryptograhic key
 * @property {ArrayBuffer} payload The payload to be sealed
 * @property {string} keyId The id of the key to use in sealing
 * @property {KeyType} keyType The type of key to use in sealing
 * @property {EncryptionAlgorithm} algorithm The cryptographic algorithm to seal with (optional)
 */
export interface SealInput {
  payload: ArrayBuffer
  keyId: string
  keyType: KeyType
  algorithm?: EncryptionAlgorithm
}

/**
 * Input used to seal a string with multiple KeyPair ids
 * @property {ArrayBuffer} payload The payload to be sealed
 * @property {string[]} keyIds An array of the KeyPair ids to seal with as strings
 * @property {ArrayBuffer} iv The IV used to seal (optional)
 */
export interface SealWithKeyPairIdsInput {
  payload: ArrayBuffer
  keyIds: string[]
  iv?: ArrayBuffer
}

/**
 * The result of a `sealStringWithKeyPairIds` operation
 * @property {ArrayBuffer} sealedPayload The sealed payload
 * @property {ArrayBuffer[]} sealedCiperKeys An array containing the result of sealing the cipher key, used to seal the payload, with each KeyPair and the KeyPair id
 */
export interface SealWithKeyPairIdsOutput {
  sealedPayload: ArrayBuffer
  sealedCipherKeys: { sealedValue: ArrayBuffer; keyId: string }[]
}

export interface UnsealWithKeyPairIdInput {
  sealedPayload: ArrayBuffer
  sealedCipherKey: ArrayBuffer
  keyPairId: string
  iv?: ArrayBuffer
}

/**
 * Input used to encrypt the data with the input symmetric key.
 *
 * @property {ArrayBuffer} key The symmetric key used to encrypt the data.
 * @property {ArrayBuffer} data Data to encrypted.
 * @property {ArrayBuffer} iv (Optional) The initialization vector. Must be 128 bit in size for AES-CBC and 96 for AES-GCM.
 */
export interface EncryptWithSymmetricKeyInput {
  key: ArrayBuffer
  data: ArrayBuffer
  iv?: ArrayBuffer
}

/**
 * Input used to decrypt the data with the input symmetric key.
 *
 * @property {ArrayBuffer} key The symmetric key used to decrypt the data.
 * @property {ArrayBuffer} data Data to decrypt.
 * @property {ArrayBuffer} iv (Optional) The initialization vector. Must be 128 bit in size for AES-CBC and 96 for AES-GCM.
 */
export interface DecryptWithSymmetricKeyInput {
  key: ArrayBuffer
  data: ArrayBuffer
  iv?: ArrayBuffer
}

/**
 * Input used to unwrap a symmetric key that was sealed under a named
 * symmetric key in the key store.
 *
 * @property {string} keyId The id of the key store key the data is sealed under.
 * @property {string} encrypted The base64-encoded sealed key data.
 */
export interface UnsealSymmetricKeyDataInput {
  keyId: string
  encrypted: string
}

/**
 * Input used to encrypt the data with the input public key.
 *
 * @property {ArrayBuffer} key The public key used to encrypt the data.
 * @property {ArrayBuffer} data Data to encrypted.
 * @property {EncryptionAlgorithm} algorithm Algorithm used to encrypt the data.
 * @property {PublicKeyFormat} format The format of the public key.
 */
export interface EncryptWithPublicKeyInput {
  key: ArrayBuffer
  data: ArrayBuffer
  algorithm: EncryptionAlgorithm
  format: PublicKeyFormat
}

/**
 * Result of `DeviceKeyWorker.createSingletonKeyPairIfAbsent`.
 *
 * @property {DeviceKey} key The singleton key pair's public key.
 * @property {boolean} created `true` if the call created the singleton key
 *  pair, `false` if it already existed.
 */
export interface SingletonKeyPairResult {
  key: DeviceKey
  created: boolean
}

export const SYMMETRIC_KEY_ID = 'email-symmetric-key'
const RSA_KEY_SIZE = 256
const SINGLETON_PUBLIC_KEY_ID = 'singleton-key-id'

export interface DeviceKeyWorker {
  generateRandomData(size: number): Promise<ArrayBuffer>

  generateKeyPair(): Promise<DeviceKey>

  /**
   * Gets the singleton key pair's public key. Never creates one.
   *
   * @returns The singleton's public key, or `undefined` if no singleton is
   *  recorded or its private key isn't in the key store.
   */
  getSingletonKeyPair(): Promise<DeviceKey | undefined>

  /**
   * Gets the singleton key pair, creating it if there isn't one.
   *
   * If the recorded singleton's private key is missing from the key store, a
   * replacement singleton is created and the replacement is reported as an
   * error in the log.
   */
  createSingletonKeyPairIfAbsent(): Promise<SingletonKeyPairResult>

  /**
   * The id of the singleton key pair, or `undefined` if none has been
   * created. The key pair itself may not be in the key store.
   */
  getSingletonKeyId(): Promise<string | undefined>

  /**
   * Gets the public key of a key pair in the key store.
   *
   * @param keyId Identifier of the key pair.
   * @returns The public key, or `undefined` if the key store has none.
   */
  getPublicKeyWithId(keyId: string): Promise<DeviceKey | undefined>

  /**
   * Stores the singleton key pair's public key again after an import, if it
   * is missing. Exported archives leave public keys out, so an import restores
   * only the singleton's private key. The public key is derived from it.
   */
  restoreSingletonPublicKey(): Promise<void>

  generateRandomSymmetricKey(): Promise<ArrayBuffer>

  generateCurrentSymmetricKey(): Promise<string>

  getCurrentSymmetricKeyId(): Promise<string | undefined>

  keyExists(id: string, type: KeyType): Promise<boolean>

  removeKey(id: string, type: KeyType): Promise<void>

  /**
   * Seals the given string using the provided key and algorithm.
   * @param {SealInput} input
   * @returns {string} The sealed string
   */
  sealString(input: SealInput): Promise<string>

  sealWithKeyPairIds(
    input: SealWithKeyPairIdsInput,
  ): Promise<SealWithKeyPairIdsOutput>

  encryptWithSymmetricKey(
    input: EncryptWithSymmetricKeyInput,
  ): Promise<ArrayBuffer>

  /**
   * Decrypts the given data with the given raw symmetric key bytes.
   * @param {DecryptWithSymmetricKeyInput} input
   * @returns {ArrayBuffer} The decrypted data
   */
  decryptWithSymmetricKey(
    input: DecryptWithSymmetricKeyInput,
  ): Promise<ArrayBuffer>

  encryptWithPublicKey(input: EncryptWithPublicKeyInput): Promise<ArrayBuffer>

  unsealString(input: UnsealInput): Promise<string>

  unsealWithKeyPairId(input: UnsealWithKeyPairIdInput): Promise<ArrayBuffer>

  /**
   * Unwraps a symmetric key that was sealed under a named symmetric key in
   * the key store, returning the raw key bytes.
   * @param {UnsealSymmetricKeyDataInput} input
   * @returns {ArrayBuffer} The unwrapped key bytes
   */
  unsealSymmetricKeyData(
    input: UnsealSymmetricKeyDataInput,
  ): Promise<ArrayBuffer>

  getKeyData(id: string, type: KeyType): Promise<ArrayBuffer | undefined>
}

export class DefaultDeviceKeyWorker implements DeviceKeyWorker {
  private log: Logger

  readonly Defaults = {
    Algorithm: 'RSAEncryptionOAEPAESCBC',
  }

  /**
   * Serialises every read-modify-write of the singleton key id's record, so
   * concurrent calls can't each create a "singleton" key pair.
   */
  private readonly singletonMutex = new Mutex()

  constructor(private readonly keyManager: SudoKeyManager) {
    this.log = new DefaultLogger(this.constructor.name)
  }

  private async formatDeviceKey(
    keyPairId: string,
    publicKey: PublicKey,
  ): Promise<DeviceKey> {
    const publicKeyFormat =
      new PublicKeyFormatTransformer().toDeviceKeyWorkerKeyFormat(
        publicKey.keyFormat,
      )
    const publicKeyData = btoa(
      String.fromCharCode(...new Uint8Array(publicKey.keyData)),
    )
    return {
      id: keyPairId,
      algorithm: this.Defaults.Algorithm,
      data: publicKeyData,
      format: publicKeyFormat,
    }
  }

  async generateRandomData(size: number): Promise<ArrayBuffer> {
    return await this.keyManager.generateRandomData(size)
  }

  /**
   * Generates a new Public Key pair and returns as formatted Device Key.
   */
  async generateKeyPair(): Promise<DeviceKey> {
    const keyId = v4()
    await this.keyManager.generateKeyPair(keyId)

    const publicKey = await this.keyManager.getPublicKey(keyId)
    if (publicKey === undefined) {
      throw new InternalError('Could not generate public key pair')
    }

    const deviceKey = await this.formatDeviceKey(keyId, publicKey)
    return deviceKey
  }

  async getSingletonKeyPair(): Promise<DeviceKey | undefined> {
    return await this.singletonMutex.runExclusive(async () => {
      const existing = await this.existingSingletonKeyPair()
      return existing
        ? await this.formatDeviceKey(existing.keyId, existing.publicKey)
        : undefined
    })
  }

  async createSingletonKeyPairIfAbsent(): Promise<SingletonKeyPairResult> {
    return await this.singletonMutex.runExclusive(async () => {
      const existing = await this.existingSingletonKeyPair()
      if (existing) {
        return {
          key: await this.formatDeviceKey(existing.keyId, existing.publicKey),
          created: false,
        }
      }

      // No singleton yet, or its private key is missing: start a new one.
      const missingKeyId = await this.getSingletonKeyId()
      const replacement = await this.generateSingletonKeyPair()
      if (missingKeyId) {
        this.log.error(
          'Singleton key pair has no private key in the key store; replaced it. ' +
            'Messages sealed to the missing key pair can not be read here until ' +
            'a key archive containing it is imported.',
          { missingKeyId, replacementKeyId: replacement.keyId },
        )
      } else {
        this.log.info('Created singleton key pair', {
          keyId: replacement.keyId,
        })
      }
      return {
        key: await this.formatDeviceKey(
          replacement.keyId,
          replacement.publicKey,
        ),
        created: true,
      }
    })
  }

  async getSingletonKeyId(): Promise<string | undefined> {
    const keyIdBits = await this.keyManager.getPassword(SINGLETON_PUBLIC_KEY_ID)
    if (!keyIdBits) {
      return undefined
    }
    const keyId = new TextDecoder().decode(keyIdBits)
    return keyId.length ? keyId : undefined
  }

  async getPublicKeyWithId(keyId: string): Promise<DeviceKey | undefined> {
    const publicKey = await this.keyManager.getPublicKey(keyId)
    return publicKey ? await this.formatDeviceKey(keyId, publicKey) : undefined
  }

  async restoreSingletonPublicKey(): Promise<void> {
    await this.singletonMutex.runExclusive(async () => {
      await this.restoreSingletonPublicKeyLocked()
    })
  }

  /**
   * The singleton key pair, or `undefined` if none is recorded or its private
   * key isn't in the key store. Call while holding the singleton mutex.
   *
   * A private key without a public key (for example after an import by a
   * previous version of this SDK) is repaired by deriving the public key.
   */
  private async existingSingletonKeyPair(): Promise<
    { keyId: string; publicKey: PublicKey } | undefined
  > {
    const keyId = await this.getSingletonKeyId()
    if (!keyId || !(await this.keyManager.doesPrivateKeyExist(keyId))) {
      return undefined
    }
    let publicKey = await this.keyManager.getPublicKey(keyId)
    if (!publicKey) {
      await this.restoreSingletonPublicKeyLocked()
      publicKey = await this.keyManager.getPublicKey(keyId)
    }
    if (!publicKey) {
      // Replacing the key pair would abandon the private key that messages are
      // sealed to, so fail instead.
      throw new InternalError(
        `Singleton key pair ${keyId} has a private key but no public key`,
      )
    }
    return { keyId, publicKey }
  }

  /**
   * Generates a key pair and records it as the singleton. Call while holding
   * the singleton mutex.
   *
   * The key pair is generated before its id is recorded, so a failed
   * generation never leaves the record naming a key pair that doesn't exist.
   */
  private async generateSingletonKeyPair(): Promise<{
    keyId: string
    publicKey: PublicKey
  }> {
    const keyId = v4()
    await this.keyManager.generateKeyPair(keyId)
    try {
      const publicKey = await this.keyManager.getPublicKey(keyId)
      if (publicKey === undefined) {
        throw new InternalError('Could not generate public key pair')
      }
      await this.keyManager.deletePassword(SINGLETON_PUBLIC_KEY_ID)
      await this.keyManager.addPassword(
        BufferUtil.fromString(keyId),
        SINGLETON_PUBLIC_KEY_ID,
      )
      return { keyId, publicKey }
    } catch (err) {
      try {
        await this.keyManager.deleteKeyPair(keyId)
      } catch (cleanupErr) {
        this.log.warn('Failed to remove singleton key pair after error', {
          cleanupErr,
        })
      }
      throw err
    }
  }

  private async restoreSingletonPublicKeyLocked(): Promise<void> {
    const keyId = await this.getSingletonKeyId()
    if (!keyId || (await this.keyManager.getPublicKey(keyId))) {
      return
    }
    const privateKey = await this.keyManager.getPrivateKey(keyId)
    if (!privateKey) {
      return
    }
    await this.keyManager.addPublicKey(
      await DefaultDeviceKeyWorker.derivePublicKey(privateKey),
      keyId,
    )
    this.log.info('Restored the public key of the singleton key pair', {
      keyId,
    })
  }

  /**
   * Derives the SPKI public key for a PKCS#8 RSA private key, the formats the
   * key manager stores them in.
   */
  private static async derivePublicKey(
    privateKeyData: ArrayBuffer,
  ): Promise<ArrayBuffer> {
    const algorithm = { name: 'RSA-OAEP', hash: 'SHA-1' }
    const privateKey = await crypto.subtle.importKey(
      'pkcs8',
      privateKeyData,
      algorithm,
      true,
      ['decrypt'],
    )
    const { n, e } = await crypto.subtle.exportKey('jwk', privateKey)
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n, e, alg: 'RSA-OAEP', ext: true },
      algorithm,
      true,
      ['encrypt'],
    )
    return await crypto.subtle.exportKey('spki', publicKey)
  }

  /**
   * Generates a new symmetric key and returns its bytes. Does not store it in the
   * device.
   * @returns {ArrayBuffer} The symmetric key.
   */
  async generateRandomSymmetricKey(): Promise<ArrayBuffer> {
    const keyId = v4()
    const message = 'Failed to generate symmetric key'
    try {
      await this.keyManager.generateSymmetricKey(keyId)
      const symmetricKey = await this.keyManager.getSymmetricKey(keyId)
      if (!symmetricKey) {
        throw new InternalError(message)
      }
      await this.keyManager.deleteSymmetricKey(keyId)
      return symmetricKey
    } catch (err) {
      this.log.error(message, { err })
      throw new InternalError(message)
    }
  }

  async generateCurrentSymmetricKey(): Promise<string> {
    const keyId = v4()
    const keyIdBits = new TextEncoder().encode(keyId)
    // We need to delete any old key id information before adding a new key.
    await this.keyManager.deletePassword(SYMMETRIC_KEY_ID)
    await this.keyManager.addPassword(keyIdBits.buffer, SYMMETRIC_KEY_ID)
    await this.keyManager.generateSymmetricKey(keyId)
    return keyId
  }

  async getCurrentSymmetricKeyId(): Promise<string | undefined> {
    const keyIdBits = await this.keyManager.getPassword(SYMMETRIC_KEY_ID)
    const keyId = new TextDecoder().decode(keyIdBits)
    if (!keyId.length) {
      return undefined
    }
    const symmetricKey = await this.keyManager.getSymmetricKey(keyId)
    if (!symmetricKey) {
      return undefined
    }
    return keyId
  }

  async keyExists(id: string, type: KeyType): Promise<boolean> {
    switch (type) {
      case KeyType.SymmetricKey:
        return await this.keyManager.doesSymmetricKeyExist(id)
      case KeyType.KeyPair:
        return await this.keyManager.doesPrivateKeyExist(id)
    }
  }

  async removeKey(id: string, type: KeyType): Promise<void> {
    switch (type) {
      case KeyType.SymmetricKey:
        await this.keyManager.deleteSymmetricKey(id)
        break
      case KeyType.KeyPair:
        await this.keyManager.deleteKeyPair(id)
    }
  }

  async sealString({
    keyId,
    keyType,
    payload,
    algorithm,
  }: SealInput): Promise<string> {
    switch (keyType) {
      case KeyType.KeyPair:
        const { sealedPayload, sealedCipherKeys } =
          await this.sealWithKeyPairIds({
            keyIds: [keyId],
            payload,
          })
        return this.concatArrayBuffersToString(
          sealedCipherKeys[0].sealedValue,
          sealedPayload,
        )
      case KeyType.SymmetricKey:
        return await this.sealWithSymmetricKeyId({
          keyId,
          encrypted: payload,
          algorithm,
        })
    }
  }

  async sealWithKeyPairIds(
    input: SealWithKeyPairIdsInput,
  ): Promise<SealWithKeyPairIdsOutput> {
    const symmetricKey = await this.generateRandomSymmetricKey()
    const sealedPayload = await this.keyManager.encryptWithSymmetricKey(
      symmetricKey,
      input.payload,
      { algorithm: EncryptionAlgorithm.AesCbcPkcs7Padding, iv: input.iv },
    )
    const sealedCipherKeys = await Promise.all(
      input.keyIds.map(async (keyPairId) => {
        const sealedValue = await this.keyManager.encryptWithPublicKey(
          keyPairId,
          symmetricKey,
          {
            algorithm: EncryptionAlgorithm.RsaOaepSha1, // Same as default
          },
        )
        return { sealedValue, keyId: keyPairId }
      }),
    )
    return { sealedPayload, sealedCipherKeys }
  }

  async encryptWithSymmetricKey(
    input: EncryptWithSymmetricKeyInput,
  ): Promise<ArrayBuffer> {
    try {
      return await this.keyManager.encryptWithSymmetricKey(
        input.key,
        input.data,
        { algorithm: EncryptionAlgorithm.AesCbcPkcs7Padding, iv: input.iv },
      )
    } catch (err) {
      const message = 'Failed to encrypt with symmetric key'
      this.log.error(message, { err })
      throw new InternalError(message)
    }
  }

  async decryptWithSymmetricKey({
    key,
    data,
    iv,
  }: DecryptWithSymmetricKeyInput): Promise<ArrayBuffer> {
    return await this.keyManager.decryptWithSymmetricKey(key, data, { iv })
  }

  async encryptWithPublicKey(
    input: EncryptWithPublicKeyInput,
  ): Promise<ArrayBuffer> {
    try {
      return await this.keyManager.encryptWithPublicKey(input.key, input.data, {
        algorithm: input.algorithm,
        publicKeyFormat: input.format,
      })
    } catch (err) {
      const message = 'Failed to encrypt with public key'
      this.log.error(message, { err })
      throw new InternalError(message)
    }
  }

  async unsealString({
    keyId,
    keyType,
    encrypted,
    algorithm,
  }: UnsealInput): Promise<string> {
    switch (keyType) {
      case KeyType.KeyPair:
        return await this.unsealStringWithKeyPairId({
          keyPairId: keyId,
          encrypted,
        })
      case KeyType.SymmetricKey:
        return await this.unsealWithSymmetricKeyId({
          symmetricKeyId: keyId,
          encrypted,
          algorithm,
        })
    }
  }

  async unsealWithKeyPairId(
    input: UnsealWithKeyPairIdInput,
  ): Promise<ArrayBuffer> {
    try {
      const unsealedCipherKey = await this.keyManager.decryptWithPrivateKey(
        input.keyPairId,
        input.sealedCipherKey,
        { algorithm: EncryptionAlgorithm.RsaOaepSha1 },
      )

      if (!unsealedCipherKey) {
        throw new DecodeError('Could not unseal cipher key')
      }

      return await this.decryptWithSymmetricKey({
        key: unsealedCipherKey,
        data: input.sealedPayload,
        iv: input.iv,
      })
    } catch (e) {
      console.error('error decrypting', { e })
      throw e
    }
  }

  async getKeyData(
    id: string,
    type: KeyType,
  ): Promise<ArrayBuffer | undefined> {
    switch (type) {
      case KeyType.SymmetricKey:
        return await this.keyManager.getSymmetricKey(id)
      default:
        this.log.info('Case not implemented', { type })
        return undefined
    }
  }

  /**
   * Appends `buffer2` to the end of `buffer1` and returns the result as a string
   * @param {ArrayBuffer} buffer1
   * @param {ArrayBuffer} buffer2
   * @returns {string} The resulting string
   */
  private concatArrayBuffersToString(
    buffer1: ArrayBuffer,
    buffer2: ArrayBuffer,
  ): string {
    const transitoryBuffer = new Uint8Array(
      buffer1.byteLength + buffer2.byteLength,
    )
    transitoryBuffer.set(new Uint8Array(buffer1), 0)
    transitoryBuffer.set(new Uint8Array(buffer2), buffer1.byteLength)
    return arrayBufferToBase64(transitoryBuffer.buffer)
  }

  private async sealWithSymmetricKeyId({
    keyId,
    encrypted,
    algorithm,
  }: {
    keyId: string
    encrypted: ArrayBuffer
    algorithm?: EncryptionAlgorithm
  }): Promise<string> {
    const options = algorithm ? { algorithm } : {}

    const sealed = await this.keyManager.encryptWithSymmetricKeyName(
      keyId,
      encrypted,
      options,
    )
    return arrayBufferToBase64(sealed)
  }

  async unsealSymmetricKeyData({
    keyId,
    encrypted,
  }: UnsealSymmetricKeyDataInput): Promise<ArrayBuffer> {
    const decodeEncrypted = Base64.decode(encrypted)
    try {
      return await this.keyManager.decryptWithSymmetricKeyName(
        keyId,
        decodeEncrypted,
        {},
      )
    } catch (err) {
      if (err instanceof KeyNotFoundError) {
        throw err
      }
      const message = 'Could not unwrap sealed key data'
      this.log.error(message, { err })
      throw new DecodeError(message)
    }
  }

  private async unsealWithSymmetricKeyId({
    symmetricKeyId,
    encrypted,
    algorithm,
  }: {
    symmetricKeyId: string
    encrypted: string
    algorithm?: EncryptionAlgorithm
  }): Promise<string> {
    const decodeEncrypted = Base64.decode(encrypted)
    let unsealedBuffer: ArrayBuffer
    try {
      const options = algorithm ? { algorithm } : {}
      unsealedBuffer = await this.keyManager.decryptWithSymmetricKeyName(
        symmetricKeyId,
        decodeEncrypted,
        options,
      )
    } catch (err) {
      const message = 'Could not unseal sealed payload'
      this.log.error(message, { err })
      throw new DecodeError(message)
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(unsealedBuffer)
    } catch (err) {
      const message = 'Could not decode unsealed payload as UTF-8'
      this.log.error(message, { err })
      throw new DecodeError(message)
    }
  }

  private async unsealStringWithKeyPairId({
    keyPairId,
    encrypted,
  }: {
    keyPairId: string
    encrypted: string
  }): Promise<string> {
    const decodeEncrypted = Base64.decode(encrypted)
    const encryptedCipherKeyB64 = decodeEncrypted.slice(0, RSA_KEY_SIZE)
    const encryptedData = decodeEncrypted.slice(RSA_KEY_SIZE)
    if ((await this.keyManager.getPrivateKey(keyPairId)) === undefined) {
      throw new KeyNotFoundError(`Key pair id not found: ${keyPairId}`)
    }
    let cipherKey: ArrayBuffer | undefined
    try {
      cipherKey = await this.keyManager.decryptWithPrivateKey(
        keyPairId,
        encryptedCipherKeyB64,
      )
    } catch (err) {
      const message = 'Could not decrypt AES key from sealed string'
      this.log.error(message, { err })
      throw new DecodeError(message)
    }
    if (!cipherKey) {
      throw new DecodeError('Could not extract AES key from sealed string')
    }
    let unsealedBuffer: ArrayBuffer
    try {
      unsealedBuffer = await this.keyManager.decryptWithSymmetricKey(
        cipherKey,
        encryptedData,
        { algorithm: EncryptionAlgorithm.AesCbcPkcs7Padding },
      )
    } catch (err) {
      const message = 'Could not unseal sealed payload'
      this.log.error(message, { err })
      throw new DecodeError(message)
    } finally {
      // zero out our copy of the cipher key
      new Uint8Array(cipherKey).fill(0)
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(unsealedBuffer)
    } catch (err) {
      const message = 'Could not decode unsealed payload as UTF-8'
      this.log.error(message, { err })
      throw new DecodeError('Could not decode unsealed payload as UTF-8')
    }
  }
}
