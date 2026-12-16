/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { SudoKeyManager } from '@sudoplatform/sudo-common'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import {
  DefaultDeviceKeyWorker,
  KeyType,
} from '../../../src/private/data/common/deviceKeyWorker'
import { getEmailServiceConfig } from '../../../src/private/data/common/config'
import { S3Client } from '../../../src/private/data/common/s3Client'

const IDENTITY_ID_CLAIM_NAME = 'custom:identityId'
const SYMMETRIC_KEY_ENCRYPTION_ALGORITHM = 'AES/CBC/PKCS7Padding'

/**
 * Rewrites an existing draft's S3 object in place so it looks like a draft
 * that was sealed directly with the device symmetric key, the way drafts
 * were sealed before per-draft keys were introduced. The object has no
 * `wrapped-key` metadata, matching what a pre-upgrade draft would have.
 *
 * Used by integration tests to exercise the legacy-draft-upgrade path
 * against a live backend without needing a dedicated legacy fixture.
 */
export const overwriteDraftAsLegacyFormat = async ({
  userClient,
  keyManager,
  s3Client,
  emailAddressId,
  emailAliasId,
  id,
  rfc822Data,
}: {
  userClient: SudoUserClient
  keyManager: SudoKeyManager
  s3Client: S3Client
  emailAddressId: string
  emailAliasId?: string
  id: string
  rfc822Data: ArrayBuffer
}): Promise<void> => {
  const identityId = (await userClient.getUserClaim(
    IDENTITY_ID_CLAIM_NAME,
  )) as string
  const config = getEmailServiceConfig()
  const deviceKeyWorker = new DefaultDeviceKeyWorker(keyManager)

  const keyId = await deviceKeyWorker.getCurrentSymmetricKeyId()
  if (!keyId) {
    throw new Error('No current device symmetric key found')
  }

  const sealed = await deviceKeyWorker.sealString({
    keyType: KeyType.SymmetricKey,
    keyId,
    payload: rfc822Data,
  })

  let key = `${identityId}/email/${emailAddressId}/draft`
  if (emailAliasId) {
    key = `${key}/mask/${emailAliasId}`
  }
  key = `${key}/${id}`

  await s3Client.upload({
    bucket: config.bucket,
    region: config.region,
    key,
    body: sealed,
    metadata: {
      'key-id': keyId,
      algorithm: SYMMETRIC_KEY_ENCRYPTION_ALGORITHM,
    },
  })
}
