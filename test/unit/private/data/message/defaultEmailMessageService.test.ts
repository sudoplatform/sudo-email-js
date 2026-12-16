/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Base64,
  Buffer as BufferUtil,
  DecodeError,
  KeyNotFoundError,
  PublicKeyFormat,
} from '@sudoplatform/sudo-common'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import {
  anything,
  capture,
  instance,
  mock,
  reset,
  verify,
  when,
} from 'ts-mockito'
import { MockedClass } from 'vitest'
import { v4 } from 'uuid'
import {
  ConnectionState,
  EmailAttachment,
  EmailMessage,
  EmailMessageSubscriber,
  EncryptionStatus,
  ScheduledDraftMessageState,
  UpdateEmailMessagesInput,
} from '../../../../../src'
import {
  EmailMessageEncryptionStatus,
  OnEmailMessageDeletedSubscription,
  ScheduledDraftMessageState as ScheduledDraftMessageStateGql,
  UpdateEmailMessagesStatus,
} from '../../../../../src/gen/graphqlTypes'
import { ApiClient } from '../../../../../src/private/data/common/apiClient'
import {
  DeviceKeyWorker,
  KeyType,
} from '../../../../../src/private/data/common/deviceKeyWorker'
import {
  S3BulkDeleteError,
  S3Client,
  S3ClientListOutput,
  S3DownloadError,
  S3Error,
  S3GetHeadObjectDataError,
} from '../../../../../src/private/data/common/s3Client'
import { SubscriptionManager } from '../../../../../src/private/data/common/subscriptionManager'
import { DefaultEmailMessageService } from '../../../../../src/private/data/message/defaultEmailMessageService'
import { EmailMessageServiceDeleteDraftsError } from '../../../../../src/private/domain/entities/message/emailMessageService'
import {
  InternalError,
  MessageNotFoundError,
  MessageSizeLimitExceededError,
  UnsupportedKeyTypeError,
} from '../../../../../src/public/errors'
import { SortOrder } from '../../../../../src/public/typings/sortOrder'
import {
  arrayBufferToString,
  stringToArrayBuffer,
} from '../../../../../src/private/util/buffer'
import { DraftEmailMessageDataFactory } from '../../../data-factory/draftEmailMessage'
import { EmailMessageRfc822DataFactory } from '../../../data-factory/emailMessageRfc822Data'
import { EntityDataFactory } from '../../../data-factory/entity'
import { GraphQLDataFactory } from '../../../data-factory/graphQL'
import * as zlibAsync from '../../../../../src/private/util/zlibAsync'
import {
  EmailMessageDetails,
  Rfc822MessageDataProcessor,
} from '../../../../../src/private/util/rfc822MessageDataProcessor'
import { EmailAddressPublicInfoEntity } from '../../../../../src/private/domain/entities/account/emailAddressPublicInfoEntity'
import { SecurePackage } from '../../../../../src/private/domain/entities/secure/securePackage'
import { SecureEmailAttachmentType } from '../../../../../src/private/domain/entities/secure/secureEmailAttachmentType'
import { EmailCryptoService } from '../../../../../src/private/domain/entities/secure/emailCryptoService'
import { DateTime } from 'luxon'
import { SecurePackageDataFactory } from '../../../data-factory/securePackage'
import { EmailMessageBodyCache } from '../../../../../src/private/domain/entities/message/emailMessageBodyCache'

const identityServiceConfig = DraftEmailMessageDataFactory.identityServiceConfig

const mockOneclickUnsub = 'https://example.com/oneclick'
const mockMailtoUnsub = 'mailto:unsub@example.com'
const mockLandingPageUnsub = 'https://example.com/landing'
interface HeaderOptions {
  // Use null to explicitly exclude key
  hasAttachments?: boolean | null
  includeDate?: boolean
  includeOneClickUrlUnsub?: boolean
  includeMailToUnsub?: boolean
  includeLandingPageUrlUnsub?: boolean
}
const unsealedHeaderDetailsString = ({
  hasAttachments = false,
  includeDate = true,
  includeLandingPageUrlUnsub: includeLandingPageUnsub = false,
  includeMailToUnsub = false,
  includeOneClickUrlUnsub: includeOneClickUnsub = false,
}: HeaderOptions) => {
  const obj: any = {
    bcc: [],
    to: [{ emailAddress: 'testie@unittest.org' }],
    from: [{ emailAddress: 'testie@unittest.org' }],
    cc: [],
    replyTo: [],
    subject: 'testSubject',
  }
  if (hasAttachments !== null) {
    obj.hasAttachments = hasAttachments
  }
  if (includeDate) {
    obj.date = '1970-01-01T00:00:00.002Z'
  }
  if (includeLandingPageUnsub) {
    obj.landingPageUrl = mockLandingPageUnsub
  }
  if (includeMailToUnsub) {
    obj.mailto = mockMailtoUnsub
  }
  if (includeOneClickUnsub) {
    obj.oneClickUrl = mockOneclickUnsub
  }
  return JSON.stringify(obj)
}

vi.mock('../../../../../src/private/data/common/subscriptionManager')
const ViMockSubscriptionManager = SubscriptionManager as MockedClass<
  typeof SubscriptionManager
>
vi.mock('../../../../../src/private/data/secure/defaultEmailCryptoService')

describe('DefaultEmailMessageService Test Suite', () => {
  const mockSymmetricKeyId = 'symmetricKeyId'
  const mockAppSync = mock<ApiClient>()
  const mockUserClient = mock<SudoUserClient>()
  const mockDeviceKeyWorker = mock<DeviceKeyWorker>()
  const mockS3Client = mock<S3Client>()
  const mockEmailCryptoService = mock<EmailCryptoService>()
  const mockEmailMessageBodyCache = mock<EmailMessageBodyCache>()
  const mockSubscriptionManager =
    mock<
      SubscriptionManager<
        OnEmailMessageDeletedSubscription,
        EmailMessageSubscriber
      >
    >()
  const gunzipSpy = vi.spyOn(zlibAsync, 'gunzipAsync')
  const parseInternetMessageDataSpy = vi.spyOn(
    Rfc822MessageDataProcessor,
    'parseInternetMessageData',
  )
  let instanceUnderTest: DefaultEmailMessageService
  let timestamp: Date
  let mockMessageId: string

  beforeEach(() => {
    ViMockSubscriptionManager.mockImplementation(function () {
      return instance(mockSubscriptionManager)
    })
    reset(mockAppSync)
    reset(mockUserClient)
    reset(mockDeviceKeyWorker)
    reset(mockS3Client)
    reset(mockDeviceKeyWorker)
    reset(mockEmailCryptoService)
    reset(mockEmailMessageBodyCache)
    reset(mockSubscriptionManager)
    timestamp = new Date(1)
    mockMessageId = v4()
    instanceUnderTest = new DefaultEmailMessageService(
      instance(mockAppSync),
      instance(mockUserClient),
      instance(mockS3Client),
      instance(mockDeviceKeyWorker),
      identityServiceConfig,
      instance(mockEmailCryptoService),
      instance(mockEmailMessageBodyCache),
    )
    when(mockUserClient.getUserClaim(anything())).thenResolve('identityId')
    when(mockEmailMessageBodyCache.get(anything())).thenResolve(undefined)
    when(mockEmailMessageBodyCache.put(anything())).thenResolve()
    when(mockEmailMessageBodyCache.deleteMessage(anything())).thenResolve()
    when(mockDeviceKeyWorker.getCurrentSymmetricKeyId()).thenResolve(
      mockSymmetricKeyId,
    )
    when(mockDeviceKeyWorker.sealString(anything())).thenResolve('')
    when(mockDeviceKeyWorker.keyExists(anything(), anything())).thenResolve(
      true,
    )
    when(mockAppSync.sendEmailMessage(anything())).thenResolve({
      id: mockMessageId,
      createdAtEpochMs: timestamp.getMilliseconds(),
    })
    when(mockAppSync.sendMaskedEmailMessage(anything())).thenResolve({
      id: mockMessageId,
      createdAtEpochMs: timestamp.getMilliseconds(),
    })
  })

  describe('sendMessage', () => {
    const emailMessageMaxOutboundMessageSize = 9999999
    const encodedOriginalMessage = stringToArrayBuffer(v4())
    const encodeToInternetMessageBufferSpy = vi.spyOn(
      Rfc822MessageDataProcessor,
      'encodeToInternetMessageBuffer',
    )
    let message: EmailMessageDetails
    beforeEach(() => {
      encodeToInternetMessageBufferSpy.mockReset()
      encodeToInternetMessageBufferSpy.mockReturnValueOnce(
        encodedOriginalMessage,
      )
      when(mockS3Client.upload(anything())).thenResolve({
        key: v4(),
        lastModified: new Date(),
      })
      message = {
        from: [{ emailAddress: `from-${v4()}@example.com` }],
      }
    })

    it('calls s3 upload', async () => {
      const senderEmailAddressId = v4()
      await instanceUnderTest.sendMessage({
        message,
        senderEmailAddressId,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockS3Client.upload(anything())).once()
      const [s3Inputs] = capture(mockS3Client.upload).first()
      expect(s3Inputs).toStrictEqual<typeof s3Inputs>({
        bucket: identityServiceConfig.transientBucket,
        region: identityServiceConfig.region,
        key: expect.stringMatching(
          new RegExp(`^identityId\/email\/${senderEmailAddressId}\/.+`),
        ),
        body: arrayBufferToString(encodedOriginalMessage),
      })
    })

    it('calls appsync', async () => {
      const senderEmailAddressId = v4()
      await instanceUnderTest.sendMessage({
        message,
        senderEmailAddressId,
        emailMessageMaxOutboundMessageSize,
      })
      verify(mockAppSync.sendEmailMessage(anything())).once()
      const [appSyncInput] = capture(mockAppSync.sendEmailMessage).first()
      expect(appSyncInput).toStrictEqual<typeof appSyncInput>({
        emailAddressId: senderEmailAddressId,
        message: {
          key: expect.stringMatching(
            new RegExp(`identityId/email/${senderEmailAddressId}/.+`),
          ),
          bucket: identityServiceConfig.transientBucket,
          region: identityServiceConfig.region,
        },
      })
    })

    it('returns result of appsync', async () => {
      const resultId = v4()
      when(mockAppSync.sendEmailMessage(anything())).thenResolve({
        id: resultId,
        createdAtEpochMs: timestamp.getMilliseconds(),
      })
      await expect(
        instanceUnderTest.sendMessage({
          message,
          senderEmailAddressId: 'dummyId',
          emailMessageMaxOutboundMessageSize,
        }),
      ).resolves.toStrictEqual({ id: resultId, createdAt: timestamp })
    })

    it('respects outgoing message size limit', async () => {
      const limit = 10485769 // 10mb
      encodeToInternetMessageBufferSpy
        .mockReset()
        .mockReturnValueOnce(Buffer.alloc(limit + 1).buffer)

      await expect(
        instanceUnderTest.sendMessage({
          message,
          senderEmailAddressId: v4(),
          emailMessageMaxOutboundMessageSize: limit,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('calls s3 upload with senderEmailAliasId', async () => {
      const senderEmailAliasId = v4()
      await instanceUnderTest.sendMessage({
        message,
        senderEmailAliasId,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockS3Client.upload(anything())).once()
      const [s3Inputs] = capture(mockS3Client.upload).first()
      expect(s3Inputs).toStrictEqual<typeof s3Inputs>({
        bucket: identityServiceConfig.transientBucket,
        region: identityServiceConfig.region,
        key: expect.stringMatching(
          new RegExp(`^identityId\/email\/${senderEmailAliasId}\/.+`),
        ),
        body: arrayBufferToString(encodedOriginalMessage),
      })
    })

    it('calls appsync with senderEmailAliasId', async () => {
      const senderEmailAliasId = v4()
      await instanceUnderTest.sendMessage({
        message,
        senderEmailAliasId,
        emailMessageMaxOutboundMessageSize,
      })
      verify(mockAppSync.sendMaskedEmailMessage(anything())).once()
      const [appSyncInput] = capture(mockAppSync.sendMaskedEmailMessage).first()
      expect(appSyncInput).toStrictEqual<typeof appSyncInput>({
        emailMaskId: senderEmailAliasId,
        encryptionStatus: EmailMessageEncryptionStatus.Unencrypted,
        message: {
          key: expect.stringMatching(
            new RegExp(`identityId/email/${senderEmailAliasId}/.+`),
          ),
          bucket: identityServiceConfig.transientBucket,
          region: identityServiceConfig.region,
        },
        rfc822Header: {
          from: message.from[0].emailAddress,
          to: message.to?.map((a) => a.emailAddress) ?? [],
          cc: message.cc?.map((a) => a.emailAddress) ?? [],
          bcc: message.bcc?.map((a) => a.emailAddress) ?? [],
          replyTo: message.replyTo?.map((a) => a.emailAddress) ?? [],
          subject: message.subject,
          hasAttachments: false,
          dateEpochMs: expect.any(Number),
        },
      })
    })
  })

  describe('sendEncryptedMessage', () => {
    const emailMessageMaxOutboundMessageSize = 9999999
    const encodeToInternetMessageBufferSpy = vi.spyOn(
      Rfc822MessageDataProcessor,
      'encodeToInternetMessageBuffer',
    )
    let message: EmailMessageDetails
    let emailAddressesPublicInfo: EmailAddressPublicInfoEntity[]
    let senderEmailAddressId: string
    let resultId: string
    let securePackage: SecurePackage
    let encodedOriginalMessage: ArrayBuffer
    let encodedEncryptedMessage: ArrayBuffer
    beforeEach(() => {
      encodedOriginalMessage = stringToArrayBuffer(v4())
      encodedEncryptedMessage = stringToArrayBuffer(v4())
      securePackage = new SecurePackage(
        new Set<EmailAttachment>().add({
          filename: 'encryptedKey',
          data: v4(),
          inlineAttachment: false,
          contentTransferEncoding: 'base64',
          mimeType: 'mimeType',
        }),
        {
          filename: 'encryptedBody',
          data: v4(),
          inlineAttachment: false,
          contentTransferEncoding: 'base64',
          mimeType: 'mimeType',
        },
      )
      encodeToInternetMessageBufferSpy
        .mockReturnValueOnce(encodedOriginalMessage) // First call
        .mockReturnValue(encodedEncryptedMessage) // Second call
      when(mockEmailCryptoService.encrypt(anything(), anything())).thenResolve(
        securePackage,
      )
      when(mockS3Client.upload(anything())).thenResolve({
        key: v4(),
        lastModified: new Date(),
      })
      resultId = v4()
      when(mockAppSync.sendEncryptedEmailMessage(anything())).thenResolve({
        id: resultId,
        createdAtEpochMs: timestamp.getMilliseconds(),
      })
      message = {
        from: [{ emailAddress: `from-${v4()}@example.com` }],
      }
      emailAddressesPublicInfo = [
        {
          emailAddress: `to-${v4()}`,
          keyId: `keyID-${v4()}`,
          publicKeyDetails: {
            publicKey: `keyData-${v4()}`,
            keyFormat: PublicKeyFormat.RSAPublicKey,
            algorithm: 'testAlgorithm',
          },
          enableEncryption: true,
        },
      ]
      senderEmailAddressId = v4()
    })

    it('encodes the original message data', async () => {
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      // It'll get called twice but we are just checking the first call here
      expect(encodeToInternetMessageBufferSpy).toHaveBeenCalledTimes(2)
      expect(encodeToInternetMessageBufferSpy).toHaveBeenNthCalledWith(
        1,
        message,
        { decodeEncodedFields: true },
      )
    })

    it('encrypts the encoded message data', async () => {
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockEmailCryptoService.encrypt(anything(), anything())).once()
      const [rfc822DataArg, recipientsAndSenderPublicInfoArg] = capture(
        mockEmailCryptoService.encrypt,
      ).first()
      expect(rfc822DataArg).toEqual(encodedOriginalMessage)
      expect(recipientsAndSenderPublicInfoArg).toStrictEqual(
        emailAddressesPublicInfo,
      )
    })

    it('filters out duplicate public keys', async () => {
      const recipientsAndSenderPublicInfoWithDupKey: EmailAddressPublicInfoEntity[] =
        [...emailAddressesPublicInfo, emailAddressesPublicInfo[0]]
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo: recipientsAndSenderPublicInfoWithDupKey,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockEmailCryptoService.encrypt(anything(), anything())).once()
      const [rfc822DataArg, recipientsAndSenderPublicInfoArg] = capture(
        mockEmailCryptoService.encrypt,
      ).first()
      expect(rfc822DataArg).toEqual(encodedOriginalMessage)
      expect(recipientsAndSenderPublicInfoArg).toStrictEqual(
        emailAddressesPublicInfo,
      )
    })

    it('encodes the encrypted message', async () => {
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      // Here we will check the second call to this
      expect(encodeToInternetMessageBufferSpy).toHaveBeenCalledTimes(2)
      expect(encodeToInternetMessageBufferSpy).toHaveBeenNthCalledWith(2, {
        ...message,
        attachments: securePackage.toArray(),
        encryptionStatus: EncryptionStatus.ENCRYPTED,
      })
    })

    it('uploads the encrypted message to s3', async () => {
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockS3Client.upload(anything())).once()
      const [s3Inputs] = capture(mockS3Client.upload).first()
      expect(s3Inputs).toStrictEqual<typeof s3Inputs>({
        bucket: identityServiceConfig.transientBucket,
        region: identityServiceConfig.region,
        key: expect.stringMatching(
          new RegExp(`^identityId\/email\/${senderEmailAddressId}\/.+`),
        ),
        body: arrayBufferToString(encodedEncryptedMessage),
      })
    })

    it('calls appSync to send the encrypted message', async () => {
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAddressId: senderEmailAddressId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockAppSync.sendEncryptedEmailMessage(anything())).once()
      const [appSyncInput] = capture(
        mockAppSync.sendEncryptedEmailMessage,
      ).first()
      expect(appSyncInput).toStrictEqual<typeof appSyncInput>({
        emailAddressId: senderEmailAddressId,
        message: {
          key: expect.stringMatching(
            new RegExp(`identityId/email/${senderEmailAddressId}/.+`),
          ),
          bucket: identityServiceConfig.transientBucket,
          region: identityServiceConfig.region,
        },
        rfc822Header: {
          from: message.from[0].emailAddress,
          to: message.to?.map((a) => a.emailAddress) ?? [],
          cc: message.cc?.map((a) => a.emailAddress) ?? [],
          bcc: message.bcc?.map((a) => a.emailAddress) ?? [],
          replyTo: message.replyTo?.map((a) => a.emailAddress) ?? [],
          subject: message.subject,
          hasAttachments: false,
          dateEpochMs: expect.any(Number),
        },
      })
    })

    it('returns the result of the appSync call', async () => {
      await expect(
        instanceUnderTest.sendEncryptedMessage({
          message: message,
          senderEmailAddressId: senderEmailAddressId,
          emailAddressesPublicInfo,
          emailMessageMaxOutboundMessageSize,
        }),
      ).resolves.toStrictEqual({ id: resultId, createdAt: timestamp })
    })

    it('respects outgoing message size limit', async () => {
      const limit = 10485769 // 10mb
      encodeToInternetMessageBufferSpy
        .mockReset()
        .mockReturnValueOnce(encodedOriginalMessage) // First call
        .mockReturnValueOnce(Buffer.alloc(limit + 1).buffer) // Second call

      await expect(
        instanceUnderTest.sendEncryptedMessage({
          message,
          senderEmailAddressId: senderEmailAddressId,
          emailAddressesPublicInfo,
          emailMessageMaxOutboundMessageSize: limit,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('uploads the encrypted message to s3 with senderEmailAliasId', async () => {
      const senderEmailAliasId = v4()
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAliasId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockS3Client.upload(anything())).once()
      const [s3Inputs] = capture(mockS3Client.upload).first()
      expect(s3Inputs).toStrictEqual<typeof s3Inputs>({
        bucket: identityServiceConfig.transientBucket,
        region: identityServiceConfig.region,
        key: expect.stringMatching(
          new RegExp(`^identityId\/email\/${senderEmailAliasId}\/.+`),
        ),
        body: arrayBufferToString(encodedEncryptedMessage),
      })
    })

    it('calls appSync to send the encrypted message with senderEmailAliasId', async () => {
      const senderEmailAliasId = v4()
      await instanceUnderTest.sendEncryptedMessage({
        message: message,
        senderEmailAliasId,
        emailAddressesPublicInfo,
        emailMessageMaxOutboundMessageSize,
      })

      verify(mockAppSync.sendMaskedEmailMessage(anything())).once()
      const [appSyncInput] = capture(mockAppSync.sendMaskedEmailMessage).first()
      expect(appSyncInput).toStrictEqual<typeof appSyncInput>({
        emailMaskId: senderEmailAliasId,
        encryptionStatus: EmailMessageEncryptionStatus.Encrypted,
        message: {
          key: expect.stringMatching(
            new RegExp(`identityId/email/${senderEmailAliasId}/.+`),
          ),
          bucket: identityServiceConfig.transientBucket,
          region: identityServiceConfig.region,
        },
        rfc822Header: {
          from: message.from[0].emailAddress,
          to: message.to?.map((a) => a.emailAddress) ?? [],
          cc: message.cc?.map((a) => a.emailAddress) ?? [],
          bcc: message.bcc?.map((a) => a.emailAddress) ?? [],
          replyTo: message.replyTo?.map((a) => a.emailAddress) ?? [],
          subject: message.subject,
          hasAttachments: false,
          dateEpochMs: expect.any(Number),
        },
      })
    })
  })

  describe('updateMessages', () => {
    it('calls appSync correctly for a single message to update', async () => {
      const ids = [v4()]
      const folderId = v4()
      when(mockAppSync.updateEmailMessages(anything())).thenResolve({
        status: UpdateEmailMessagesStatus.Success,
      })
      const input: UpdateEmailMessagesInput = {
        ids,
        values: { folderId, seen: true },
      }
      const updateEmailMessages = await instanceUnderTest.updateMessages(input)
      expect(updateEmailMessages).toStrictEqual({
        status: UpdateEmailMessagesStatus.Success,
        successMessages: undefined,
        failureMessages: undefined,
      })
      const [inputArgs] = capture(mockAppSync.updateEmailMessages).first()
      expect(inputArgs).toStrictEqual<typeof inputArgs>({
        messageIds: ids,
        values: { folderId, seen: true },
      })
      verify(mockAppSync.updateEmailMessages(anything())).once()
    })

    it('calls appSync correctly for multiple messages to update', async () => {
      const ids = [v4(), v4(), v4()]
      const folderId = v4()
      when(mockAppSync.updateEmailMessages(anything())).thenResolve({
        status: UpdateEmailMessagesStatus.Success,
      })
      const input: UpdateEmailMessagesInput = {
        ids,
        values: { folderId, seen: true },
      }
      const updateEmailMessages = await instanceUnderTest.updateMessages(input)
      expect(updateEmailMessages).toStrictEqual({
        status: UpdateEmailMessagesStatus.Success,
        successMessages: undefined,
        failureMessages: undefined,
      })
      const [inputArgs] = capture(mockAppSync.updateEmailMessages).first()
      expect(inputArgs).toStrictEqual<typeof inputArgs>({
        messageIds: ids,
        values: { folderId, seen: true },
      })
      verify(mockAppSync.updateEmailMessages(anything())).once()
    })
  })

  describe('getMessages', () => {
    beforeEach(() => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        // unsealedHeaderDetailsString,
        unsealedHeaderDetailsString({}),
      )
    })

    it('calls appsync correctly', async () => {
      when(mockAppSync.getEmailMessage(anything())).thenResolve(
        GraphQLDataFactory.sealedEmailMessage,
      )
      const id = v4()
      const result = await instanceUnderTest.getMessage({
        id,
      })
      verify(mockAppSync.getEmailMessage(anything())).once()
      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual<typeof idArg>(id)
      expect(result).toEqual(EntityDataFactory.emailMessage)
    })

    it.each`
      json                                                     | name       | expected
      ${unsealedHeaderDetailsString({ hasAttachments: true })} | ${'true'}  | ${true}
      ${unsealedHeaderDetailsString({})}                       | ${'false'} | ${false}
      ${unsealedHeaderDetailsString({ hasAttachments: null })} | ${'unset'} | ${false}
    `(
      'unseals correctly when hasAttachments is $name',
      async ({ json, expected }) => {
        when(mockAppSync.getEmailMessage(anything())).thenResolve(
          GraphQLDataFactory.sealedEmailMessage,
        )
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        const id = v4()
        const result = await instanceUnderTest.getMessage({
          id,
        })
        verify(mockAppSync.getEmailMessage(anything())).once()
        const [idArg] = capture(mockAppSync.getEmailMessage).first()
        expect(idArg).toStrictEqual<typeof idArg>(id)
        expect(result).toEqual({
          ...EntityDataFactory.emailMessage,
          hasAttachments: expected,
        })
      },
    )

    it.each`
      json                                                   | name       | expected
      ${unsealedHeaderDetailsString({})}                     | ${'set'}   | ${new Date(2.0)}
      ${unsealedHeaderDetailsString({ includeDate: false })} | ${'unset'} | ${undefined}
    `('unseals correctly when date is $name', async ({ json, expected }) => {
      when(mockAppSync.getEmailMessage(anything())).thenResolve(
        GraphQLDataFactory.sealedEmailMessage,
      )
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
      const id = v4()
      const result = await instanceUnderTest.getMessage({
        id,
      })
      verify(mockAppSync.getEmailMessage(anything())).once()
      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual<typeof idArg>(id)
      expect(result).toEqual({
        ...EntityDataFactory.emailMessage,
        date: expected,
      })
    })

    it.each`
      json                                                                 | name                | expected
      ${unsealedHeaderDetailsString({ includeLandingPageUrlUnsub: true })} | ${'landingPageUrl'} | ${mockLandingPageUnsub}
      ${unsealedHeaderDetailsString({ includeMailToUnsub: true })}         | ${'mailto'}         | ${mockMailtoUnsub}
      ${unsealedHeaderDetailsString({ includeOneClickUrlUnsub: true })}    | ${'oneClickUrl'}    | ${mockOneclickUnsub}
    `(
      'unseals correctly when $name unsubscribe header is set',
      async ({ json, name, expected }) => {
        when(mockAppSync.getEmailMessage(anything())).thenResolve(
          GraphQLDataFactory.sealedEmailMessage,
        )
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        const id = v4()
        const result = await instanceUnderTest.getMessage({
          id,
        })
        verify(mockAppSync.getEmailMessage(anything())).once()
        const [idArg] = capture(mockAppSync.getEmailMessage).first()
        expect(idArg).toStrictEqual<typeof idArg>(id)
        expect(result).toEqual({
          ...EntityDataFactory.emailMessage,
          [name]: expected,
        })
      },
    )

    it('calls appsync correctly with undefined result', async () => {
      when(mockAppSync.getEmailMessage(anything())).thenResolve(undefined)
      const id = v4()
      const result = await instanceUnderTest.getMessage({
        id,
      })
      verify(mockAppSync.getEmailMessage(anything())).once()
      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual<typeof idArg>(id)
      expect(result).toEqual(undefined)
    })

    it('returns transformed result', async () => {
      when(mockAppSync.getEmailMessage(anything())).thenResolve(
        GraphQLDataFactory.sealedEmailMessage,
      )
      const id = v4()
      await expect(
        instanceUnderTest.getMessage({
          id,
        }),
      ).resolves.toEqual(EntityDataFactory.emailMessage)
      verify(mockAppSync.getEmailMessage(anything())).once()
    })
  })

  describe('listMessages', () => {
    beforeEach(() => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedHeaderDetailsString({}),
      )
    })

    it('calls appsync correctly', async () => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const result = await instanceUnderTest.listMessages({})
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                     | name       | expected
      ${unsealedHeaderDetailsString({ hasAttachments: true })} | ${'true'}  | ${true}
      ${unsealedHeaderDetailsString({})}                       | ${'false'} | ${false}
      ${unsealedHeaderDetailsString({ hasAttachments: null })} | ${'unset'} | ${false}
    `(
      'unseals correctly when hasAttachments is $name',
      async ({ json, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessages(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const result = await instanceUnderTest.listMessages({})
        verify(
          mockAppSync.listEmailMessages(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              hasAttachments: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it.each`
      json                                                   | name       | expected
      ${unsealedHeaderDetailsString({})}                     | ${'set'}   | ${new Date(2.0)}
      ${unsealedHeaderDetailsString({ includeDate: false })} | ${'unset'} | ${undefined}
    `('unseals correctly when date is $name', async ({ json, expected }) => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const result = await instanceUnderTest.listMessages({})
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      expect(result).toStrictEqual({
        emailMessages: [
          {
            ...EntityDataFactory.emailMessage,
            date: expected,
          },
        ],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                                 | name                | expected
      ${unsealedHeaderDetailsString({ includeLandingPageUrlUnsub: true })} | ${'landingPageUrl'} | ${mockLandingPageUnsub}
      ${unsealedHeaderDetailsString({ includeMailToUnsub: true })}         | ${'mailto'}         | ${mockMailtoUnsub}
      ${unsealedHeaderDetailsString({ includeOneClickUrlUnsub: true })}    | ${'oneClickUrl'}    | ${mockOneclickUnsub}
    `(
      'unseals correctly when $name unsubscribe header is set',
      async ({ json, name, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessages(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const result = await instanceUnderTest.listMessages({})
        verify(
          mockAppSync.listEmailMessages(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              [name]: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it('returns transformed result', async () => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      await expect(instanceUnderTest.listMessages({})).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it.each`
      sortOrder         | test
      ${SortOrder.Asc}  | ${'ascending'}
      ${SortOrder.Desc} | ${'descending'}
    `('returns transformed result ordered $test', async ({ sortOrder }) => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      await expect(
        instanceUnderTest.listMessages({
          sortOrder,
        }),
      ).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for sortDate date range successfully', async () => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const result = await instanceUnderTest.listMessages({
        dateRange: {
          sortDate: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [dateRangeArg] = capture(mockAppSync.listEmailMessages).first()
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        sortDateEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for updatedAt date range successfully', async () => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const result = await instanceUnderTest.listMessages({
        dateRange: {
          updatedAt: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [dateRangeArg] = capture(mockAppSync.listEmailMessages).first()
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        updatedAtEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for includeDeletedMessages successfully', async () => {
      when(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const result = await instanceUnderTest.listMessages({
        includeDeletedMessages: true,
      })
      const [
        dateRangeArg,
        limitArg,
        sortOrderArg,
        nextTokenArg,
        includeDeletedMessagesArg,
      ] = capture(mockAppSync.listEmailMessages).first()
      expect(includeDeletedMessagesArg).toStrictEqual(true)
      verify(
        mockAppSync.listEmailMessages(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })
  })

  describe('listMessagesForEmailAddressId', () => {
    beforeEach(() => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedHeaderDetailsString({}),
      )
    })

    it('calls appsync correctly', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      const result = await instanceUnderTest.listMessagesForEmailAddressId({
        emailAddressId,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      const [inputArg] = capture(
        mockAppSync.listEmailMessagesForEmailAddressId,
      ).first()
      expect(inputArg).toStrictEqual<typeof inputArg>(emailAddressId)
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                     | name       | expected
      ${unsealedHeaderDetailsString({ hasAttachments: true })} | ${'true'}  | ${true}
      ${unsealedHeaderDetailsString({})}                       | ${'false'} | ${false}
      ${unsealedHeaderDetailsString({ hasAttachments: null })} | ${'unset'} | ${false}
    `(
      'unseals correctly when hasAttachments is $name',
      async ({ json, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessagesForEmailAddressId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const emailAddressId = v4()
        const result = await instanceUnderTest.listMessagesForEmailAddressId({
          emailAddressId,
        })
        verify(
          mockAppSync.listEmailMessagesForEmailAddressId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        const [inputArg] = capture(
          mockAppSync.listEmailMessagesForEmailAddressId,
        ).first()
        expect(inputArg).toStrictEqual<typeof inputArg>(emailAddressId)
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              hasAttachments: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it.each`
      json                                                   | name       | expected
      ${unsealedHeaderDetailsString({})}                     | ${'set'}   | ${new Date(2.0)}
      ${unsealedHeaderDetailsString({ includeDate: false })} | ${'unset'} | ${undefined}
    `('unseals correctly when date is $name', async ({ json, expected }) => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      const result = await instanceUnderTest.listMessagesForEmailAddressId({
        emailAddressId,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      const [inputArg] = capture(
        mockAppSync.listEmailMessagesForEmailAddressId,
      ).first()
      expect(inputArg).toStrictEqual<typeof inputArg>(emailAddressId)
      expect(result).toStrictEqual({
        emailMessages: [
          {
            ...EntityDataFactory.emailMessage,
            date: expected,
          },
        ],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                                 | name                | expected
      ${unsealedHeaderDetailsString({ includeLandingPageUrlUnsub: true })} | ${'landingPageUrl'} | ${mockLandingPageUnsub}
      ${unsealedHeaderDetailsString({ includeMailToUnsub: true })}         | ${'mailto'}         | ${mockMailtoUnsub}
      ${unsealedHeaderDetailsString({ includeOneClickUrlUnsub: true })}    | ${'oneClickUrl'}    | ${mockOneclickUnsub}
    `(
      'unseals correctly when $name unsubscribe header is set',
      async ({ json, name, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessagesForEmailAddressId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const emailAddressId = v4()
        const result = await instanceUnderTest.listMessagesForEmailAddressId({
          emailAddressId,
        })
        verify(
          mockAppSync.listEmailMessagesForEmailAddressId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        const [inputArg] = capture(
          mockAppSync.listEmailMessagesForEmailAddressId,
        ).first()
        expect(inputArg).toStrictEqual<typeof inputArg>(emailAddressId)
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              [name]: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it('returns transformed result', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      await expect(
        instanceUnderTest.listMessagesForEmailAddressId({
          emailAddressId,
        }),
      ).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it.each`
      sortOrder         | test
      ${SortOrder.Asc}  | ${'ascending'}
      ${SortOrder.Desc} | ${'descending'}
    `('returns transformed result ordered $test', async ({ sortOrder }) => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      await expect(
        instanceUnderTest.listMessagesForEmailAddressId({
          emailAddressId,
          sortOrder,
        }),
      ).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for sortDate date range successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      const result = await instanceUnderTest.listMessagesForEmailAddressId({
        emailAddressId,
        dateRange: {
          sortDate: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [idArg, dateRangeArg] = capture(
        mockAppSync.listEmailMessagesForEmailAddressId,
      ).first()
      expect(idArg).toStrictEqual<typeof idArg>(emailAddressId)
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        sortDateEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for updatedAt date range successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      const result = await instanceUnderTest.listMessagesForEmailAddressId({
        emailAddressId,
        dateRange: {
          updatedAt: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [idArg, dateRangeArg] = capture(
        mockAppSync.listEmailMessagesForEmailAddressId,
      ).first()
      expect(idArg).toStrictEqual<typeof idArg>(emailAddressId)
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        updatedAtEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for includeDeletedMessages successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const emailAddressId = v4()
      const result = await instanceUnderTest.listMessagesForEmailAddressId({
        emailAddressId,
        includeDeletedMessages: true,
      })
      const [
        idArg,
        dateRangeArg,
        limitArg,
        sortOrderArg,
        nextTokenArg,
        includeDeletedMessagesArg,
      ] = capture(mockAppSync.listEmailMessagesForEmailAddressId).first()
      expect(idArg).toStrictEqual<typeof idArg>(emailAddressId)
      expect(includeDeletedMessagesArg).toStrictEqual(true)
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailAddressId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })
  })

  describe('listMessagesForEmailFolderId', () => {
    beforeEach(() => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedHeaderDetailsString({}),
      )
    })

    it('calls appsync correctly', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      const result = await instanceUnderTest.listMessagesForEmailFolderId({
        folderId,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      const [inputArg] = capture(
        mockAppSync.listEmailMessagesForEmailFolderId,
      ).first()
      expect(inputArg).toStrictEqual<typeof inputArg>(folderId)
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                     | name       | expected
      ${unsealedHeaderDetailsString({ hasAttachments: true })} | ${'true'}  | ${true}
      ${unsealedHeaderDetailsString({})}                       | ${'false'} | ${false}
      ${unsealedHeaderDetailsString({ hasAttachments: null })} | ${'unset'} | ${false}
    `(
      'unseals correctly when hasAttachments is $name',
      async ({ json, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessagesForEmailFolderId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const folderId = v4()
        const result = await instanceUnderTest.listMessagesForEmailFolderId({
          folderId,
        })
        verify(
          mockAppSync.listEmailMessagesForEmailFolderId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        const [inputArg] = capture(
          mockAppSync.listEmailMessagesForEmailFolderId,
        ).first()
        expect(inputArg).toStrictEqual<typeof inputArg>(folderId)
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              hasAttachments: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it.each`
      json                                                   | name       | expected
      ${unsealedHeaderDetailsString({})}                     | ${'set'}   | ${new Date(2.0)}
      ${unsealedHeaderDetailsString({ includeDate: false })} | ${'unset'} | ${undefined}
    `('unseals correctly when date is $name', async ({ json, expected }) => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      const result = await instanceUnderTest.listMessagesForEmailFolderId({
        folderId,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
      const [inputArg] = capture(
        mockAppSync.listEmailMessagesForEmailFolderId,
      ).first()
      expect(inputArg).toStrictEqual<typeof inputArg>(folderId)
      expect(result).toStrictEqual({
        emailMessages: [
          {
            ...EntityDataFactory.emailMessage,
            date: expected,
          },
        ],
        nextToken: undefined,
      })
    })

    it.each`
      json                                                                 | name                | expected
      ${unsealedHeaderDetailsString({ includeLandingPageUrlUnsub: true })} | ${'landingPageUrl'} | ${mockLandingPageUnsub}
      ${unsealedHeaderDetailsString({ includeMailToUnsub: true })}         | ${'mailto'}         | ${mockMailtoUnsub}
      ${unsealedHeaderDetailsString({ includeOneClickUrlUnsub: true })}    | ${'oneClickUrl'}    | ${mockOneclickUnsub}
    `(
      'unseals correctly when $name unsubscribe header is set',
      async ({ json, name, expected }) => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(json)
        when(
          mockAppSync.listEmailMessagesForEmailFolderId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).thenResolve(GraphQLDataFactory.emailMessageConnection)
        const folderId = v4()
        const result = await instanceUnderTest.listMessagesForEmailFolderId({
          folderId,
        })
        verify(
          mockAppSync.listEmailMessagesForEmailFolderId(
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
            anything(),
          ),
        ).once()
        const [inputArg] = capture(
          mockAppSync.listEmailMessagesForEmailFolderId,
        ).first()
        expect(inputArg).toStrictEqual<typeof inputArg>(folderId)
        expect(result).toStrictEqual({
          emailMessages: [
            {
              ...EntityDataFactory.emailMessage,
              [name]: expected,
            },
          ],
          nextToken: undefined,
        })
      },
    )

    it('returns transformed result', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      await expect(
        instanceUnderTest.listMessagesForEmailFolderId({
          folderId,
        }),
      ).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it.each`
      sortOrder         | test
      ${SortOrder.Asc}  | ${'ascending'}
      ${SortOrder.Desc} | ${'descending'}
    `('returns transformed result ordered $test', async ({ sortOrder }) => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      await expect(
        instanceUnderTest.listMessagesForEmailFolderId({
          folderId,
          sortOrder,
        }),
      ).resolves.toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for sortDate date range successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      const result = await instanceUnderTest.listMessagesForEmailFolderId({
        folderId,
        dateRange: {
          sortDate: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [idArg, dateRangeArg] = capture(
        mockAppSync.listEmailMessagesForEmailFolderId,
      ).first()
      expect(idArg).toStrictEqual<typeof idArg>(folderId)
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        sortDateEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for updatedAt date range successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      const result = await instanceUnderTest.listMessagesForEmailFolderId({
        folderId,
        dateRange: {
          updatedAt: {
            startDate: new Date(1),
            endDate: new Date(2),
          },
        },
      })
      const [idArg, dateRangeArg] = capture(
        mockAppSync.listEmailMessagesForEmailFolderId,
      ).first()
      expect(idArg).toStrictEqual<typeof idArg>(folderId)
      expect(dateRangeArg).toStrictEqual(<typeof dateRangeArg>{
        updatedAtEpochMs: {
          endDateEpochMs: 2,
          startDateEpochMs: 1,
        },
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })

    it('returns result for includeDeletedMessages successfully', async () => {
      when(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).thenResolve(GraphQLDataFactory.emailMessageConnection)
      const folderId = v4()
      const result = await instanceUnderTest.listMessagesForEmailFolderId({
        folderId,
        includeDeletedMessages: true,
      })
      const [
        idArg,
        dateRangeArg,
        limitArg,
        sortOrderArg,
        nextTokenArg,
        includeDeletedMessagesArg,
      ] = capture(mockAppSync.listEmailMessagesForEmailFolderId).first()
      expect(idArg).toStrictEqual<typeof idArg>(folderId)
      expect(includeDeletedMessagesArg).toStrictEqual(true)
      expect(result).toStrictEqual({
        emailMessages: [EntityDataFactory.emailMessage],
        nextToken: undefined,
      })
      verify(
        mockAppSync.listEmailMessagesForEmailFolderId(
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
          anything(),
        ),
      ).once()
    })
  })

  describe('saveDraft', () => {
    let mockPerDraftKey: ArrayBuffer
    const mockWrappedKey = 'wrappedPerDraftKeyCipherText'
    const mockSealedBody = stringToArrayBuffer('sealedBody')

    beforeEach(() => {
      mockPerDraftKey = stringToArrayBuffer(v4())
      when(mockDeviceKeyWorker.generateRandomData(anything())).thenResolve(
        mockPerDraftKey,
      )
      when(mockDeviceKeyWorker.sealString(anything())).thenResolve(
        mockWrappedKey,
      )
      when(mockDeviceKeyWorker.encryptWithSymmetricKey(anything())).thenCall(
        async () => mockSealedBody,
      )
      when(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).thenResolve(
        mockPerDraftKey,
      )
    })

    it('throws error if symmetric key does not exist', async () => {
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      when(mockDeviceKeyWorker.getCurrentSymmetricKeyId()).thenResolve(
        undefined,
      )
      await expect(
        instanceUnderTest.saveDraft({
          rfc822Data: stringToArrayBuffer(''),
          senderEmailAddressId: '',
        }),
      ).rejects.toThrow(new KeyNotFoundError('Symmetric key not found'))
      verify(mockDeviceKeyWorker.getCurrentSymmetricKeyId()).once()
    })

    it.each`
      claim        | testName
      ${undefined} | ${'not found'}
      ${1}         | ${'not a string'}
      ${''}        | ${'is empty string'}
    `('throws an error if identity id claim $testName', async ({ claim }) => {
      when(mockUserClient.getUserClaim(anything())).thenResolve(claim)
      await expect(
        instanceUnderTest.saveDraft({
          rfc822Data: stringToArrayBuffer(''),
          senderEmailAddressId: '',
        }),
      ).rejects.toThrow(new InternalError('Unable to find identity id'))
    })

    it('generates a new per-draft key and wraps it under the current device key', async () => {
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      await instanceUnderTest.saveDraft({
        rfc822Data,
        senderEmailAddressId,
      })

      verify(mockDeviceKeyWorker.generateRandomData(anything())).once()
      const [randomDataArgs] = capture(
        mockDeviceKeyWorker.generateRandomData,
      ).first()
      expect(randomDataArgs).toBe(32)

      verify(mockDeviceKeyWorker.sealString(anything())).once()
      const [sealArgs] = capture(mockDeviceKeyWorker.sealString).first()
      expect(sealArgs).toStrictEqual<typeof sealArgs>({
        payload: mockPerDraftKey,
        keyType: KeyType.SymmetricKey,
        keyId: 'symmetricKeyId',
      })
    })

    it('seals the rfc822 data with the new per-draft key, not the device key', async () => {
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      await instanceUnderTest.saveDraft({
        rfc822Data,
        senderEmailAddressId,
      })

      verify(mockDeviceKeyWorker.encryptWithSymmetricKey(anything())).once()
      const [encryptArgs] = capture(
        mockDeviceKeyWorker.encryptWithSymmetricKey,
      ).first()
      expect(encryptArgs).toStrictEqual<typeof encryptArgs>({
        key: mockPerDraftKey,
        data: rfc822Data,
      })
    })

    it('uses the non-transient bucket to upload to s3', async () => {
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      await instanceUnderTest.saveDraft({
        rfc822Data,
        senderEmailAddressId,
      })
      verify(mockS3Client.upload(anything())).once()
      const [uploadArgs] = capture(mockS3Client.upload).first()
      expect(uploadArgs.body).toStrictEqual(Base64.encode(mockSealedBody))
    })

    it('calls s3 upload with correct parameters', async () => {
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      const result = await instanceUnderTest.saveDraft({
        rfc822Data,
        senderEmailAddressId,
      })
      verify(mockS3Client.upload(anything())).once()
      const [uploadArgs] = capture(mockS3Client.upload).first()
      expect(uploadArgs.body).toStrictEqual(Base64.encode(mockSealedBody))
      expect(uploadArgs.key).toContain(senderEmailAddressId)
      expect(uploadArgs.key).toContain(`draft/${result.id}`)
      expect(uploadArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(uploadArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(uploadArgs.metadata).toStrictEqual({
        [instanceUnderTest['Defaults'].Metadata.KeyIdName]: mockSymmetricKeyId,
        [instanceUnderTest['Defaults'].Metadata.AlgorithmName]:
          instanceUnderTest['Defaults'].SymmetricKeyEncryptionAlgorithm,
        [instanceUnderTest['Defaults'].Metadata.WrappedKeyName]: mockWrappedKey,
      })
    })

    it('properly handles email alias id', async () => {
      const emailAliasId = v4()
      when(mockS3Client.upload(anything())).thenResolve({
        key: '',
        lastModified: new Date(),
      })
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      const result = await instanceUnderTest.saveDraft({
        rfc822Data,
        senderEmailAddressId,
        emailAliasId,
      })
      verify(mockS3Client.upload(anything())).once()
      const [uploadArgs] = capture(mockS3Client.upload).first()
      expect(uploadArgs.body).toStrictEqual(Base64.encode(mockSealedBody))
      expect(uploadArgs.key).toContain(senderEmailAddressId)
      expect(uploadArgs.key).toContain(
        `draft/mask/${emailAliasId}/${result.id}`,
      )
      expect(uploadArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(uploadArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(uploadArgs.metadata).toStrictEqual({
        [instanceUnderTest['Defaults'].Metadata.KeyIdName]: mockSymmetricKeyId,
        [instanceUnderTest['Defaults'].Metadata.AlgorithmName]:
          instanceUnderTest['Defaults'].SymmetricKeyEncryptionAlgorithm,
        [instanceUnderTest['Defaults'].Metadata.WrappedKeyName]: mockWrappedKey,
      })
    })

    describe('updating an existing draft sealed with a per-draft key', () => {
      const existingMetadata = {
        'key-id': 'existingKeyId',
        algorithm: 'AES/CBC/PKCS7Padding',
        'wrapped-key': 'existingWrappedKeyCipherText',
      }

      it('reuses the existing per-draft key instead of generating a new one', async () => {
        when(mockS3Client.upload(anything())).thenResolve({
          key: '',
          lastModified: new Date(),
        })
        const rfc822Data = stringToArrayBuffer(v4())
        const senderEmailAddressId = v4()
        const id = v4()
        await instanceUnderTest.saveDraft({
          rfc822Data,
          senderEmailAddressId,
          id,
          existingMetadata,
        })

        verify(mockDeviceKeyWorker.generateRandomData(anything())).never()
        verify(mockDeviceKeyWorker.sealString(anything())).never()
        verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).once()
        const [unsealArgs] = capture(
          mockDeviceKeyWorker.unsealSymmetricKeyData,
        ).first()
        expect(unsealArgs).toStrictEqual<typeof unsealArgs>({
          keyId: existingMetadata['key-id'],
          encrypted: existingMetadata['wrapped-key'],
        })

        verify(mockDeviceKeyWorker.encryptWithSymmetricKey(anything())).once()
        const [encryptArgs] = capture(
          mockDeviceKeyWorker.encryptWithSymmetricKey,
        ).first()
        expect(encryptArgs.key).toStrictEqual(mockPerDraftKey)

        const [uploadArgs] = capture(mockS3Client.upload).first()
        expect(uploadArgs.metadata).toStrictEqual(existingMetadata)
      })

      it('upgrades a legacy draft (no wrapped-key) to a new per-draft key', async () => {
        when(mockS3Client.upload(anything())).thenResolve({
          key: '',
          lastModified: new Date(),
        })
        const rfc822Data = stringToArrayBuffer(v4())
        const senderEmailAddressId = v4()
        const id = v4()
        await instanceUnderTest.saveDraft({
          rfc822Data,
          senderEmailAddressId,
          id,
          existingMetadata: {
            'key-id': 'legacyKeyId',
            algorithm: 'AES/CBC/PKCS7Padding',
          },
        })

        verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
        verify(mockDeviceKeyWorker.generateRandomData(anything())).once()
        verify(mockDeviceKeyWorker.sealString(anything())).once()

        const [uploadArgs] = capture(mockS3Client.upload).first()
        expect(uploadArgs.metadata).toStrictEqual({
          'key-id': mockSymmetricKeyId,
          algorithm: 'AES/CBC/PKCS7Padding',
          'wrapped-key': mockWrappedKey,
        })
      })
    })
  })

  describe('deleteEmailMessages', () => {
    it('deletes a single message successfully', async () => {
      when(mockAppSync.deleteEmailMessages(anything())).thenResolve([])
      await expect(
        instanceUnderTest.deleteMessages({ ids: ['1'] }),
      ).resolves.toStrictEqual([])
    })

    it('deletes multiple messages successfully', async () => {
      when(mockAppSync.deleteEmailMessages(anything())).thenResolve([])
      await expect(
        instanceUnderTest.deleteMessages({ ids: ['1', '2', '3', '4'] }),
      ).resolves.toStrictEqual([])
    })
  })

  describe('getDraft', () => {
    it('gets draft successfully', async () => {
      when(mockS3Client.download(anything())).thenResolve(
        DraftEmailMessageDataFactory.s3ClientDownloadOutput,
      )
      const unsealedDraft = 'unsealedDraft'
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedDraft,
      )
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).resolves.toEqual({
        id: DraftEmailMessageDataFactory.getDraftInput.id,
        emailAddressId:
          DraftEmailMessageDataFactory.getDraftInput.emailAddressId,
        updatedAt:
          DraftEmailMessageDataFactory.s3ClientDownloadOutput.lastModified,
        rfc822Data: BufferUtil.fromString(unsealedDraft),
        metadata: DraftEmailMessageDataFactory.s3ClientDownloadOutput.metadata,
      })

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()

      const [downloadArgs] = capture(mockS3Client.download).first()
      expect(downloadArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(downloadArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(downloadArgs.key).toContain(
        DraftEmailMessageDataFactory.getDraftInput.emailAddressId,
      )
      expect(downloadArgs.key).toContain(
        `draft/${DraftEmailMessageDataFactory.getDraftInput.id}`,
      )
    })

    it('successfully gets draft with email alias id', async () => {
      const emailAliasId = v4()
      when(mockS3Client.download(anything())).thenResolve(
        DraftEmailMessageDataFactory.s3ClientDownloadOutput,
      )
      const unsealedDraft = 'unsealedDraft'
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedDraft,
      )
      await expect(
        instanceUnderTest.getDraft({
          ...DraftEmailMessageDataFactory.getDraftInput,
          emailAliasId,
        }),
      ).resolves.toEqual({
        id: DraftEmailMessageDataFactory.getDraftInput.id,
        emailAddressId:
          DraftEmailMessageDataFactory.getDraftInput.emailAddressId,
        updatedAt:
          DraftEmailMessageDataFactory.s3ClientDownloadOutput.lastModified,
        rfc822Data: BufferUtil.fromString(unsealedDraft),
        emailAliasId,
        metadata: DraftEmailMessageDataFactory.s3ClientDownloadOutput.metadata,
      })

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()

      const [downloadArgs] = capture(mockS3Client.download).first()
      expect(downloadArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(downloadArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(downloadArgs.key).toContain(
        DraftEmailMessageDataFactory.getDraftInput.emailAddressId,
      )
      expect(downloadArgs.key).toContain(
        `draft/mask/${emailAliasId}/${DraftEmailMessageDataFactory.getDraftInput.id}`,
      )
    })

    it('returns undefined if s3 download throws NoSuchKey', async () => {
      when(mockS3Client.download(anything())).thenThrow(
        new S3DownloadError({
          key: 'testKey',
          msg: 'test error',
          code: S3Error.NoSuchKey,
        }),
      )
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).resolves.toBeUndefined()

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()
    })

    it('throws error if s3 download throws error other than NoSuchKey', async () => {
      when(mockS3Client.download(anything())).thenThrow(
        new S3DownloadError({
          key: 'testKey',
          msg: 'test error',
          code: S3Error.NoSuchKey + 1,
        }),
      )
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).rejects.toThrow('test error')

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()
    })

    it('throws error if no metadata at all', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        lastModified: new Date(),
        body: DraftEmailMessageDataFactory.s3ClientDownloadOutput.body,
      })
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).rejects.toThrow(
        new InternalError('No metadata associated with s3 object'),
      )

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()
    })

    it('throws error if no s3 keyId in metadata', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        lastModified: new Date(),
        body: DraftEmailMessageDataFactory.s3ClientDownloadOutput.body,
        metadata: {},
      })
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).rejects.toThrow(
        new InternalError('No sealed keyId associated with s3 object'),
      )

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()
    })

    it('throws error if no algorithm in metadata', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        lastModified: new Date(),
        body: DraftEmailMessageDataFactory.s3ClientDownloadOutput.body,
        metadata: { 'key-id': 'testKeyId' },
      })
      await expect(
        instanceUnderTest.getDraft(DraftEmailMessageDataFactory.getDraftInput),
      ).rejects.toThrow(
        new InternalError('No sealed algorithm associated with s3 object'),
      )

      verify(mockS3Client.download(anything())).once()
      verify(mockDeviceKeyWorker.unsealString(anything())).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailCryptoService.decrypt(anything())).never()
    })

    describe('E2EE path', () => {
      const dummyUnsealedWithBodyContentId = `content_${SecureEmailAttachmentType.BODY.contentId}`
      const unsealedDraft = 'unsealedDraft'
      beforeEach(() => {
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
          dummyUnsealedWithBodyContentId,
        )
        parseInternetMessageDataSpy.mockResolvedValue(
          EmailMessageRfc822DataFactory.emailMessageDetails({
            attachments: SecurePackageDataFactory.securePackage().toArray(),
          }),
        )
        when(mockEmailCryptoService.decrypt(anything())).thenResolve(
          stringToArrayBuffer(unsealedDraft),
        )
      })

      it('gets draft successfully', async () => {
        when(mockS3Client.download(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        await expect(
          instanceUnderTest.getDraft(
            DraftEmailMessageDataFactory.getDraftInput,
          ),
        ).resolves.toEqual({
          id: DraftEmailMessageDataFactory.getDraftInput.id,
          emailAddressId:
            DraftEmailMessageDataFactory.getDraftInput.emailAddressId,
          updatedAt:
            DraftEmailMessageDataFactory.s3ClientDownloadOutput.lastModified,
          rfc822Data: BufferUtil.fromString(unsealedDraft),
          metadata:
            DraftEmailMessageDataFactory.s3ClientDownloadOutput.metadata,
        })

        verify(mockS3Client.download(anything())).once()
        verify(mockDeviceKeyWorker.unsealString(anything())).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailCryptoService.decrypt(anything())).once()
      })

      it('throws DecodeError if no attachments found', async () => {
        when(mockS3Client.download(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        parseInternetMessageDataSpy.mockResolvedValue(
          EmailMessageRfc822DataFactory.emailMessageDetails(),
        )

        await expect(
          instanceUnderTest.getDraft(
            DraftEmailMessageDataFactory.getDraftInput,
          ),
        ).rejects.toBeInstanceOf(DecodeError)

        verify(mockS3Client.download(anything())).once()
        verify(mockDeviceKeyWorker.unsealString(anything())).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailCryptoService.decrypt(anything())).never()
      })

      it('throws DecodeError if keyAttachments not found', async () => {
        when(mockS3Client.download(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        parseInternetMessageDataSpy.mockResolvedValue(
          EmailMessageRfc822DataFactory.emailMessageDetails({
            attachments: [
              SecurePackageDataFactory.securePackage().getBodyAttachment(),
            ],
          }),
        )

        await expect(
          instanceUnderTest.getDraft(
            DraftEmailMessageDataFactory.getDraftInput,
          ),
        ).rejects.toBeInstanceOf(DecodeError)

        verify(mockS3Client.download(anything())).once()
        verify(mockDeviceKeyWorker.unsealString(anything())).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailCryptoService.decrypt(anything())).never()
      })

      it('throws DecodeError if body attachment not found', async () => {
        when(mockS3Client.download(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        parseInternetMessageDataSpy.mockResolvedValue(
          EmailMessageRfc822DataFactory.emailMessageDetails({
            attachments:
              SecurePackageDataFactory.securePackage().getKeyAttachments(),
          }),
        )

        await expect(
          instanceUnderTest.getDraft(
            DraftEmailMessageDataFactory.getDraftInput,
          ),
        ).rejects.toBeInstanceOf(DecodeError)

        verify(mockS3Client.download(anything())).once()
        verify(mockDeviceKeyWorker.unsealString(anything())).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailCryptoService.decrypt(anything())).never()
      })
    })

    describe('draft sealed with a per-draft key', () => {
      const perDraftKeyDownloadOutput = {
        lastModified: new Date(),
        body: Base64.encode(stringToArrayBuffer('sealedBodyCipherText')),
        metadata: {
          'key-id': 'deviceKeyId',
          algorithm: 'AES/CBC/PKCS7Padding',
          'wrapped-key': 'wrappedPerDraftKeyCipherText',
        },
      }
      let mockPerDraftKey: ArrayBuffer

      beforeEach(() => {
        mockPerDraftKey = stringToArrayBuffer(v4())
        when(mockS3Client.download(anything())).thenResolve(
          perDraftKeyDownloadOutput,
        )
        when(
          mockDeviceKeyWorker.unsealSymmetricKeyData(anything()),
        ).thenResolve(mockPerDraftKey)
        when(mockDeviceKeyWorker.decryptWithSymmetricKey(anything())).thenCall(
          async () => stringToArrayBuffer('unsealedDraft'),
        )
      })

      it('unwraps the per-draft key and decrypts the body with it, not unsealString', async () => {
        const result = await instanceUnderTest.getDraft(
          DraftEmailMessageDataFactory.getDraftInput,
        )

        verify(mockDeviceKeyWorker.unsealString(anything())).never()
        verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).once()
        const [unsealArgs] = capture(
          mockDeviceKeyWorker.unsealSymmetricKeyData,
        ).first()
        expect(unsealArgs).toStrictEqual<typeof unsealArgs>({
          keyId: perDraftKeyDownloadOutput.metadata['key-id'],
          encrypted: perDraftKeyDownloadOutput.metadata['wrapped-key'],
        })

        verify(mockDeviceKeyWorker.decryptWithSymmetricKey(anything())).once()
        const [decryptArgs] = capture(
          mockDeviceKeyWorker.decryptWithSymmetricKey,
        ).first()
        expect(decryptArgs.key).toStrictEqual(mockPerDraftKey)

        expect(result?.rfc822Data).toStrictEqual(
          stringToArrayBuffer('unsealedDraft'),
        )
        expect(result?.metadata).toStrictEqual(
          perDraftKeyDownloadOutput.metadata,
        )
      })
    })
  })

  describe('listDraftsMetadataForEmailAddressId', () => {
    it('lists drafts successfully', async () => {
      const emailAddressId = 'emailAddressId'
      const drafts: S3ClientListOutput = {
        results: [
          { key: 'draft1', lastModified: new Date(1) },
          { key: 'draft2', lastModified: new Date(2) },
          { key: 'draft3', lastModified: new Date(3) },
        ],
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)
      await expect(
        instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
        }),
      ).resolves.toEqual({
        items:
          drafts.results?.map((s3) => ({
            id: s3.key,
            emailAddressId,
            updatedAt: s3.lastModified,
          })) ?? [],
        nextToken: undefined,
        emailAddressId,
      })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(listArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(listArgs.prefix).toContain(emailAddressId)
      expect(listArgs.prefix).toContain('draft/')
    })

    it('properly handles drafts with alias id in key', async () => {
      const emailAddressId = 'emailAddressId'
      const emailAliasId = 'emailAliasId'
      const drafts: S3ClientListOutput = {
        results: [
          {
            key: `draft/mask/${emailAliasId}/draft1`,
            lastModified: new Date(1),
          },
          {
            key: `draft/mask/${emailAliasId}/draft2`,
            lastModified: new Date(2),
          },
          {
            key: `draft/mask/${emailAliasId}/draft3`,
            lastModified: new Date(3),
          },
        ],
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)
      await expect(
        instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
        }),
      ).resolves.toEqual({
        items:
          drafts.results?.map((s3) => ({
            id: s3.key,
            emailAddressId,
            updatedAt: s3.lastModified,
            emailAliasId,
          })) ?? [],
        nextToken: undefined,
        emailAddressId,
      })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(listArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(listArgs.prefix).toContain(emailAddressId)
      expect(listArgs.prefix).toContain('draft/')
    })

    it('removes key prefix correctly', async () => {
      const draftEmailMessage = 'draftEmailMessage'
      const drafts = DraftEmailMessageDataFactory.listDraftsWithPrefix(
        'identityId',
        'emailAddressId',
        draftEmailMessage,
        3,
      )
      when(mockS3Client.list(anything())).thenResolve(drafts)
      const result =
        await instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId: 'emailAddressId',
        })

      result.items.forEach((draft, i) => {
        expect(draft.id).toStrictEqual(`${draftEmailMessage}${i}`)
      })
    })

    it('respects limit parameter', async () => {
      const emailAddressId = 'emailAddressId'
      const limit = 5
      const drafts: S3ClientListOutput = {
        results: [
          { key: 'draft1', lastModified: new Date(1) },
          { key: 'draft2', lastModified: new Date(2) },
        ],
        nextToken: undefined,
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      await instanceUnderTest.listDraftsMetadataForEmailAddressId({
        emailAddressId,
        limit,
      })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.limit).toEqual(limit)
    })

    it('passes nextToken for pagination', async () => {
      const emailAddressId = 'emailAddressId'
      const nextToken = 'someToken'
      const drafts: S3ClientListOutput = {
        results: [],
        nextToken: undefined,
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      await instanceUnderTest.listDraftsMetadataForEmailAddressId({
        emailAddressId,
        nextToken,
      })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.nextToken).toEqual(nextToken)
    })

    it('returns nextToken from S3', async () => {
      const emailAddressId = 'emailAddressId'
      const drafts: S3ClientListOutput = {
        results: [{ key: 'draft1', lastModified: new Date(1) }],
        nextToken: 'nextPageToken',
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      const result =
        await instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
        })

      expect(result.nextToken).toEqual('nextPageToken')
    })

    it('uses default limit of 10 when not specified', async () => {
      const emailAddressId = 'emailAddressId'
      const drafts: S3ClientListOutput = {
        results: [],
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      await instanceUnderTest.listDraftsMetadataForEmailAddressId({
        emailAddressId,
      })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.limit).toEqual(10)
    })

    it('handles empty results', async () => {
      const emailAddressId = 'emailAddressId'
      const drafts: S3ClientListOutput = {
        results: [],
        nextToken: undefined,
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      const result =
        await instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
        })

      expect(result.items).toEqual([])
      expect(result.nextToken).toBeUndefined()
      expect(result.emailAddressId).toEqual(emailAddressId)
    })

    it('handles undefined results array', async () => {
      const emailAddressId = 'emailAddressId'
      const drafts: S3ClientListOutput = {}
      when(mockS3Client.list(anything())).thenResolve(drafts)

      const result =
        await instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
        })

      expect(result.items).toEqual([])
    })

    it('passes both limit and nextToken parameters', async () => {
      const emailAddressId = 'emailAddressId'
      const limit = 20
      const nextToken = 'paginationToken'
      const drafts: S3ClientListOutput = {
        results: [{ key: 'draft1', lastModified: new Date(1) }],
        nextToken: 'newToken',
      }
      when(mockS3Client.list(anything())).thenResolve(drafts)

      const result =
        await instanceUnderTest.listDraftsMetadataForEmailAddressId({
          emailAddressId,
          limit,
          nextToken,
        })

      verify(mockS3Client.list(anything())).once()
      const [listArgs] = capture(mockS3Client.list).first()
      expect(listArgs.limit).toEqual(limit)
      expect(listArgs.nextToken).toEqual(nextToken)
      expect(result.nextToken).toEqual('newToken')
    })
  })

  describe('deleteDrafts', () => {
    it('deletes draft successfully', async () => {
      const draftIdToDelete = 'draftIdToDelete'
      when(mockS3Client.bulkDelete(anything())).thenResolve([])
      await expect(
        instanceUnderTest.deleteDrafts({
          ids: [draftIdToDelete],
          emailAddressId: 'emailAddressId',
        }),
      ).resolves.toStrictEqual([])

      verify(mockS3Client.bulkDelete(anything())).once()
      const [s3DeleteArgs] = capture(mockS3Client.bulkDelete).first()
      expect(s3DeleteArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(s3DeleteArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(s3DeleteArgs.keys).toHaveLength(1)
      expect(s3DeleteArgs.keys[0]).toContain('emailAddressId')
      expect(s3DeleteArgs.keys[0]).toContain(`draft/${draftIdToDelete}`)
    })

    it('deletes multiple drafts successfully', async () => {
      const draftIdsToDelete = [v4(), v4()]
      when(mockS3Client.bulkDelete(anything())).thenResolve([])
      await expect(
        instanceUnderTest.deleteDrafts({
          ids: draftIdsToDelete,
          emailAddressId: 'emailAddressId',
        }),
      ).resolves.toStrictEqual([])

      verify(mockS3Client.bulkDelete(anything())).once()
      const [s3DeleteArgs] = capture(mockS3Client.bulkDelete).first()
      expect(s3DeleteArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(s3DeleteArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(s3DeleteArgs.keys).toHaveLength(draftIdsToDelete.length)
      s3DeleteArgs.keys.forEach((key, index) => {
        expect(key).toContain('emailAddressId')
        expect(key).toContain(`draft/${draftIdsToDelete[index]}`)
      })
    })

    it('properly deletes draft with a alias id', async () => {
      const draftIdToDelete = 'draftIdToDelete'
      const emailAliasId = 'emailAliasId'
      when(mockS3Client.bulkDelete(anything())).thenResolve([])
      await expect(
        instanceUnderTest.deleteDrafts({
          ids: [draftIdToDelete],
          emailAddressId: 'emailAddressId',
          emailAliasId,
        }),
      ).resolves.toStrictEqual([])

      verify(mockS3Client.bulkDelete(anything())).once()
      const [s3DeleteArgs] = capture(mockS3Client.bulkDelete).first()
      expect(s3DeleteArgs.bucket).toStrictEqual(identityServiceConfig.bucket)
      expect(s3DeleteArgs.region).toStrictEqual(identityServiceConfig.region)
      expect(s3DeleteArgs.keys).toHaveLength(1)
      expect(s3DeleteArgs.keys[0]).toContain('emailAddressId')
      expect(s3DeleteArgs.keys[0]).toContain(
        `draft/mask/${emailAliasId}/${draftIdToDelete}`,
      )
    })

    it('throws EmailMessageServiceDeleteDraftsError if s3 delete throws S3BulkDeleteError', async () => {
      when(mockS3Client.bulkDelete(anything())).thenThrow(
        new S3BulkDeleteError({ keys: ['deleteKey'] }),
      )
      await expect(
        instanceUnderTest.deleteDrafts({
          ids: ['draftIdToDelete'],
          emailAddressId: 'emailAddressId',
        }),
      ).rejects.toThrow(
        new EmailMessageServiceDeleteDraftsError(
          ['draftIdToDelete'],
          'Failed to delete Keys: deleteKey',
        ),
      )
    })

    it('rethrows error if s3 delete throws other than S3DeleteError', async () => {
      when(mockS3Client.bulkDelete(anything())).thenThrow(
        new InternalError('delete error'),
      )
      await expect(
        instanceUnderTest.deleteDrafts({
          ids: ['draftIdToDelete'],
          emailAddressId: 'emailAddressId',
        }),
      ).rejects.toThrow(new InternalError('delete error'))
    })
  })

  describe('scheduleSendDraftMessage', () => {
    let sendAt: Date
    let mockPerDraftKey: ArrayBuffer
    const mockWrappedKeyMetadata = {
      'key-id': 'testKeyId',
      algorithm: 'AES/CBC/PKCS7Padding',
      'wrapped-key': 'wrappedKeyCipherText',
    }

    beforeEach(() => {
      sendAt = DateTime.now().plus({ day: 1 }).toJSDate()
      mockPerDraftKey = stringToArrayBuffer(v4())

      when(mockS3Client.getHeadObjectData(anything())).thenResolve({
        ...DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        metadata: mockWrappedKeyMetadata,
      })
      when(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).thenResolve(
        mockPerDraftKey,
      )
      when(mockAppSync.scheduleSendDraftMessage(anything())).thenResolve(
        GraphQLDataFactory.scheduledDraftMessage,
      )
    })

    it('throws MessageNotFoundError is getHeadObjectData returns nothing', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenResolve(undefined)

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(MessageNotFoundError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('throws MessageNotFoundError if getHeadObjectData throws NoSuchKey error', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenReject(
        new S3GetHeadObjectDataError({
          code: S3Error.NoSuchKey,
          key: 'key',
        }),
      )

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(MessageNotFoundError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('passes on other S3GetHeadObjetDataError if thrown', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenReject(
        new S3GetHeadObjectDataError({
          key: 'key',
        }),
      )

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(S3GetHeadObjectDataError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('throws InternalError if no keyId found', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenResolve({
        ...DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        metadata: {
          algorithm: 'AES/CBC/PKCS7Padding',
        },
      })

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(InternalError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('throws InternalError if no algorithm found', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenResolve({
        ...DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        metadata: {
          'key-id': 'testKeyId',
        },
      })

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(InternalError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('throws UnsupportedKeyTypeError if key is not symmetric', async () => {
      when(mockS3Client.getHeadObjectData(anything())).thenResolve({
        ...DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        metadata: {
          'key-id': 'testKeyId',
          algorithm: 'otherAlgorithm',
        },
      })

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(UnsupportedKeyTypeError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).never()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('throws KeyNotFoundError if per-draft key cannot be unwrapped', async () => {
      when(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).thenReject(
        new KeyNotFoundError('testKeyId'),
      )

      await expect(
        instanceUnderTest.scheduleSendDraftMessage({
          id: EntityDataFactory.scheduledDraftMessage.id,
          emailAddressId:
            EntityDataFactory.scheduledDraftMessage.emailAddressId,
          sendAt,
        }),
      ).rejects.toThrow(KeyNotFoundError)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).once()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).never()
    })

    it('returns expected result on success', async () => {
      const result = await instanceUnderTest.scheduleSendDraftMessage({
        id: EntityDataFactory.scheduledDraftMessage.id,
        emailAddressId: EntityDataFactory.scheduledDraftMessage.emailAddressId,
        sendAt,
      })

      expect(result).toBeDefined()
      expect(result).toStrictEqual(EntityDataFactory.scheduledDraftMessage)

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).once()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).once()
    })

    it('unwraps the per-draft key using the keyId and wrapped-key from s3 metadata', async () => {
      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      await instanceUnderTest.scheduleSendDraftMessage({
        id,
        emailAddressId,
        sendAt,
      })

      const [unsealArgs] = capture(
        mockDeviceKeyWorker.unsealSymmetricKeyData,
      ).first()
      expect(unsealArgs).toStrictEqual<typeof unsealArgs>({
        keyId: mockWrappedKeyMetadata['key-id'],
        encrypted: mockWrappedKeyMetadata['wrapped-key'],
      })
    })

    it('passes correct arguments to appSync', async () => {
      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      await instanceUnderTest.scheduleSendDraftMessage({
        id,
        emailAddressId,
        sendAt,
      })

      verify(mockS3Client.getHeadObjectData(anything())).once()
      verify(mockDeviceKeyWorker.unsealSymmetricKeyData(anything())).once()
      verify(mockAppSync.scheduleSendDraftMessage(anything())).once()
      const [scheduleArgs] = capture(
        mockAppSync.scheduleSendDraftMessage,
      ).first()
      expect(scheduleArgs).toStrictEqual<typeof scheduleArgs>({
        draftMessageKey: `identityId/email/${emailAddressId}/draft/${id}`,
        emailAddressId,
        emailMaskId: undefined,
        sendAtEpochMs: sendAt.getTime(),
        symmetricKey: Base64.encode(mockPerDraftKey),
      })
    })

    it('passes emailAliasId to appSync when provided', async () => {
      when(mockAppSync.scheduleSendDraftMessage(anything())).thenResolve(
        GraphQLDataFactory.scheduledDraftMessageWithEmailAliasId,
      )

      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      const emailAliasId =
        EntityDataFactory.scheduledDraftMessageWithEmailAliasId.emailAliasId
      const result = await instanceUnderTest.scheduleSendDraftMessage({
        id,
        emailAddressId,
        emailAliasId,
        sendAt,
      })

      expect(result).toStrictEqual(
        EntityDataFactory.scheduledDraftMessageWithEmailAliasId,
      )
      verify(mockAppSync.scheduleSendDraftMessage(anything())).once()
      const [scheduleArgs] = capture(
        mockAppSync.scheduleSendDraftMessage,
      ).first()
      expect(scheduleArgs).toStrictEqual<typeof scheduleArgs>({
        draftMessageKey: `identityId/email/${emailAddressId}/draft/mask/${emailAliasId}/${id}`,
        emailAddressId,
        emailMaskId: emailAliasId,
        sendAtEpochMs: sendAt.getTime(),
        symmetricKey: Base64.encode(mockPerDraftKey),
      })
    })

    it('constructs correct S3 key with emailAliasId for getHeadObjectData', async () => {
      when(mockAppSync.scheduleSendDraftMessage(anything())).thenResolve(
        GraphQLDataFactory.scheduledDraftMessageWithEmailAliasId,
      )

      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      const emailAliasId =
        EntityDataFactory.scheduledDraftMessageWithEmailAliasId.emailAliasId
      await instanceUnderTest.scheduleSendDraftMessage({
        id,
        emailAddressId,
        emailAliasId,
        sendAt,
      })

      verify(mockS3Client.getHeadObjectData(anything())).once()
      const [s3Args] = capture(mockS3Client.getHeadObjectData).first()
      expect(s3Args.key).toBe(
        `identityId/email/${emailAddressId}/draft/mask/${emailAliasId}/${id}`,
      )
    })

    describe('legacy drafts (no wrapped-key metadata)', () => {
      let mockNewPerDraftKey: ArrayBuffer

      beforeEach(() => {
        mockNewPerDraftKey = stringToArrayBuffer(v4())
        when(mockS3Client.getHeadObjectData(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        when(mockS3Client.download(anything())).thenResolve(
          DraftEmailMessageDataFactory.s3ClientDownloadOutput,
        )
        when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
          'legacyUnsealedRfc822Data',
        )
        when(mockDeviceKeyWorker.getCurrentSymmetricKeyId()).thenResolve(
          mockSymmetricKeyId,
        )
        when(mockDeviceKeyWorker.encryptWithSymmetricKey(anything())).thenCall(
          async () => stringToArrayBuffer('sealedBody'),
        )
        when(mockDeviceKeyWorker.generateRandomData(anything())).thenResolve(
          mockNewPerDraftKey,
        )
        when(mockDeviceKeyWorker.sealString(anything())).thenResolve(
          'wrappedKeyCipherText',
        )
        when(mockS3Client.upload(anything())).thenResolve({
          key: '',
          lastModified: new Date(),
        })
      })

      it('downloads and unseals the draft with the device key', async () => {
        const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
        await instanceUnderTest.scheduleSendDraftMessage({
          id,
          emailAddressId,
          sendAt,
        })

        verify(mockS3Client.download(anything())).once()
        verify(mockDeviceKeyWorker.unsealString(anything())).once()
        const [unsealArgs] = capture(mockDeviceKeyWorker.unsealString).first()
        expect(unsealArgs).toStrictEqual<typeof unsealArgs>({
          keyType: KeyType.SymmetricKey,
          keyId: DraftEmailMessageDataFactory.s3ClientDownloadOutput.metadata?.[
            'key-id'
          ] as string,
          encrypted: DraftEmailMessageDataFactory.s3ClientDownloadOutput.body,
        })
      })

      it('re-uploads the draft sealed under a new per-draft key', async () => {
        const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
        await instanceUnderTest.scheduleSendDraftMessage({
          id,
          emailAddressId,
          sendAt,
        })

        verify(mockS3Client.upload(anything())).once()
        const [uploadArgs] = capture(mockS3Client.upload).first()
        expect(uploadArgs.metadata).toStrictEqual({
          'key-id': mockSymmetricKeyId,
          algorithm: 'AES/CBC/PKCS7Padding',
          'wrapped-key': 'wrappedKeyCipherText',
        })
      })

      it('schedules the send with the new per-draft key, not the device key', async () => {
        const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
        await instanceUnderTest.scheduleSendDraftMessage({
          id,
          emailAddressId,
          sendAt,
        })

        verify(mockAppSync.scheduleSendDraftMessage(anything())).once()
        const [scheduleArgs] = capture(
          mockAppSync.scheduleSendDraftMessage,
        ).first()
        expect(scheduleArgs.symmetricKey).toStrictEqual(
          Base64.encode(mockNewPerDraftKey),
        )
      })
    })
  })

  describe('cancelScheduledDraftMessage', () => {
    beforeEach(() => {
      when(mockAppSync.cancelScheduledDraftMessage(anything())).thenResolve(
        GraphQLDataFactory.scheduledDraftMessage.draftMessageKey,
      )
    })

    it('returns expected result on success', async () => {
      const result = await instanceUnderTest.cancelScheduledDraftMessage({
        id: EntityDataFactory.scheduledDraftMessage.id,
        emailAddressId: EntityDataFactory.scheduledDraftMessage.emailAddressId,
      })

      expect(result).toEqual(EntityDataFactory.scheduledDraftMessage.id)
    })

    it('passes correct arguments to appSync', async () => {
      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      await instanceUnderTest.cancelScheduledDraftMessage({
        id,
        emailAddressId,
      })

      verify(mockAppSync.cancelScheduledDraftMessage(anything())).once()
      const [cancelArgs] = capture(
        mockAppSync.cancelScheduledDraftMessage,
      ).first()
      expect(cancelArgs).toStrictEqual<typeof cancelArgs>({
        draftMessageKey: `identityId/email/${emailAddressId}/draft/${id}`,
        emailAddressId,
        emailMaskId: undefined,
      })
    })

    it('passes emailAliasId to appSync when provided', async () => {
      const { id, emailAddressId } = EntityDataFactory.scheduledDraftMessage
      const emailAliasId =
        EntityDataFactory.scheduledDraftMessageWithEmailAliasId.emailAliasId
      await instanceUnderTest.cancelScheduledDraftMessage({
        id,
        emailAddressId,
        emailAliasId,
      })

      verify(mockAppSync.cancelScheduledDraftMessage(anything())).once()
      const [cancelArgs] = capture(
        mockAppSync.cancelScheduledDraftMessage,
      ).first()
      expect(cancelArgs).toStrictEqual<typeof cancelArgs>({
        draftMessageKey: `identityId/email/${emailAddressId}/draft/mask/${emailAliasId}/${id}`,
        emailAddressId,
        emailMaskId: emailAliasId,
      })
    })
  })

  describe('listScheduledDraftMessagesForEmailAddressId', () => {
    beforeEach(() => {
      when(
        mockAppSync.listScheduledDraftMessagesForEmailAddressId(anything()),
      ).thenResolve(GraphQLDataFactory.scheduledDraftMessageConnection)
    })

    it('returns expected result on success', async () => {
      const result =
        await instanceUnderTest.listScheduledDraftMessagesForEmailAddressId({
          emailAddressId: EntityDataFactory.emailAccount.id,
        })

      expect(result).toEqual<typeof result>({
        scheduledDraftMessages: [EntityDataFactory.scheduledDraftMessage],
        nextToken: undefined,
      })
    })

    it('passes correct arguments to appSync', async () => {
      const { emailAddressId } = EntityDataFactory.scheduledDraftMessage
      const filter = {
        state: {
          notEqual: ScheduledDraftMessageState.CANCELLED,
        },
      }
      const limit = 5
      const nextToken = 'dummyToken'
      await instanceUnderTest.listScheduledDraftMessagesForEmailAddressId({
        emailAddressId,
        filter,
        limit,
        nextToken,
      })

      verify(
        mockAppSync.listScheduledDraftMessagesForEmailAddressId(anything()),
      ).once()
      const [listArgs] = capture(
        mockAppSync.listScheduledDraftMessagesForEmailAddressId,
      ).first()
      expect(listArgs).toStrictEqual<typeof listArgs>({
        emailAddressId,
        filter: {
          state: {
            ne: ScheduledDraftMessageStateGql.Cancelled,
          },
        },
        limit,
        nextToken,
      })
    })
  })

  describe('getEmailMessageWithBody', () => {
    const body = 'This is the message body'
    const unsealedBodyBase64 = Base64.encodeString(body)
    beforeEach(() => {
      when(mockS3Client.download(anything())).thenResolve(
        EmailMessageRfc822DataFactory.s3ClientDownloadOutput,
      )
      when(mockAppSync.getEmailMessage(anything())).thenResolve(
        GraphQLDataFactory.sealedEmailMessage,
      )
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedBodyBase64,
      )
      parseInternetMessageDataSpy.mockResolvedValue({
        from: [{ emailAddress: 'example@example.com' }],
        body,
        attachments: [],
        inlineAttachments: [],
      })
    })
    it('gets rfc822 data successfully', async () => {
      const returnedValue = await instanceUnderTest.getEmailMessageWithBody(
        EmailMessageRfc822DataFactory.getEmailMessageInput,
      )
      expect(returnedValue!.body).toEqual(body)

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
    })

    it('calls gunzip if content is zipped', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        ...EmailMessageRfc822DataFactory.s3ClientDownloadOutput,
        contentEncoding:
          'sudoplatform-compression, sudoplatform-crypto, sudoplatform-binary-data',
      })
      gunzipSpy.mockResolvedValueOnce(stringToArrayBuffer(unsealedBodyBase64))

      const returnedValue = await instanceUnderTest.getEmailMessageWithBody(
        EmailMessageRfc822DataFactory.getEmailMessageInput,
      )
      expect(returnedValue!.body).toEqual(body)

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(1)
    })

    it('does not call gunzip if contentEncoding does not include sudoplatform-compression', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        ...EmailMessageRfc822DataFactory.s3ClientDownloadOutput,
        contentEncoding: 'sudoplatform-crypto, sudoplatform-binary-data',
      })

      const result = await instanceUnderTest.getEmailMessageWithBody(
        EmailMessageRfc822DataFactory.getEmailMessageInput,
      )
      expect(result?.body).toEqual(body)

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
    })

    it('decrypts the message if the encrypted body id is found', async () => {
      const message: EmailMessageDetails = {
        from: [{ emailAddress: `from-${v4()}@example.com` }],
        attachments: [
          {
            filename: 'encryptedKey',
            data: v4(),
            inlineAttachment: false,
            contentTransferEncoding: 'base64',
            mimeType: 'mimeType',
            contentId: SecureEmailAttachmentType.KEY_EXCHANGE.contentId,
          },
          {
            filename: 'encryptedBody',
            data: v4(),
            inlineAttachment: false,
            contentTransferEncoding: 'base64',
            mimeType: 'mimeType',
            contentId: SecureEmailAttachmentType.BODY.contentId,
          },
        ],
      }
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        `${unsealedBodyBase64}\n${SecureEmailAttachmentType.BODY.contentId}`,
      )
      parseInternetMessageDataSpy.mockResolvedValueOnce(message)
      when(mockEmailCryptoService.decrypt(anything())).thenResolve(
        stringToArrayBuffer(unsealedBodyBase64),
      )

      const result = await instanceUnderTest.getEmailMessageWithBody(
        EmailMessageRfc822DataFactory.getEmailMessageInput,
      )
      expect(result?.body).toEqual(body)

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
      // One each before and after decryption
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(2)
      verify(mockEmailCryptoService.decrypt(anything())).once()
      const [securePackageArg] = capture(mockEmailCryptoService.decrypt).first()
      expect(securePackageArg).toBeInstanceOf(SecurePackage)
    })

    it('throws if given an invalid contentEncoding value', async () => {
      when(mockS3Client.download(anything())).thenResolve({
        ...EmailMessageRfc822DataFactory.s3ClientDownloadOutput,
        contentEncoding: 'some-unknown-compression-system',
      })

      await expect(
        instanceUnderTest.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        ),
      ).rejects.toThrow(DecodeError)
    })

    it('returns undefined if s3 download throws NoSuchKey', async () => {
      when(mockS3Client.download(anything())).thenThrow(
        new S3DownloadError({
          key: 'testKey',
          msg: 'test error',
          code: S3Error.NoSuchKey,
        }),
      )

      await expect(
        instanceUnderTest.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        ),
      ).resolves.toBeUndefined()

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
    })

    it('throws error if s3 download throws error other than NoSuchKey', async () => {
      when(mockS3Client.download(anything())).thenThrow(
        new S3DownloadError({
          key: 'testKey',
          msg: 'test error',
          code: S3Error.NoSuchKey + 1,
        }),
      )

      await expect(
        instanceUnderTest.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        ),
      ).rejects.toThrow('test error')

      const [s3DownloadArg] = capture(mockS3Client.download).first()
      expect(s3DownloadArg).toEqual({
        bucket: 'testBucket',
        region: 'region',
        key: 'testKey',
      })
      verify(mockS3Client.download(anything())).once()

      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
    })

    it('returns undefined if there is no message with supplied id', async () => {
      when(mockAppSync.getEmailMessage(anything())).thenResolve(undefined)

      await expect(
        instanceUnderTest.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        ),
      ).resolves.toBeUndefined()

      verify(mockS3Client.download(anything())).never()
      const [idArg] = capture(mockAppSync.getEmailMessage).first()
      expect(idArg).toStrictEqual(
        EmailMessageRfc822DataFactory.getEmailMessageInput.id,
      )
      verify(mockAppSync.getEmailMessage(anything())).once()
      expect(gunzipSpy).toHaveBeenCalledTimes(0)
    })
  })

  describe('unsealEmailMessage', () => {
    it('should unseal and decode a well formed message with valid sealed data', async () => {
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        unsealedHeaderDetailsString({}),
      )
      const sealed = EntityDataFactory.sealedEmailMessage

      await expect(
        instanceUnderTest.unsealEmailMessage(sealed),
      ).resolves.toEqual(EntityDataFactory.emailMessage)

      verify(mockDeviceKeyWorker.unsealString(anything())).once()
      const [actualInput] = capture(mockDeviceKeyWorker.unsealString).first()
      expect(actualInput).toEqual({
        encrypted: sealed.rfc822Header,
        keyId: sealed.keyId,
        keyType: KeyType.KeyPair,
      })
    })

    it('should return failed result if unsealed string is not JSON', async () => {
      when(mockDeviceKeyWorker.keyExists(anything(), anything())).thenResolve(
        true,
      )
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        '{]not json[}',
      )

      const [nodeMajorVersion] = process.versions.node.split('.').map(Number)
      const { rfc822Header, ...rest } = EntityDataFactory.sealedEmailMessage
      await expect(
        instanceUnderTest.unsealEmailMessage({ rfc822Header, ...rest }),
      ).resolves.toEqual({
        ...rest,
        from: [],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        hasAttachments: false,
        status: {
          type: 'Failed',
          // A different error is thrown here based on Node version being <20 or >=20.
          // - this should handle both scenarios.
          cause: new SyntaxError(
            nodeMajorVersion >= 22
              ? "Expected property name or '}' in JSON at position 1 (line 1 column 2)"
              : nodeMajorVersion >= 20
                ? "Expected property name or '}' in JSON at position 1"
                : 'Unexpected token ] in JSON at position 1',
          ),
        },
        date: undefined,
      })

      verify(mockDeviceKeyWorker.unsealString(anything())).once()
      const [actualInput] = capture(mockDeviceKeyWorker.unsealString).first()
      expect(actualInput).toEqual({
        encrypted: rfc822Header,
        keyId: rest.keyId,
        keyType: KeyType.KeyPair,
      })
    })

    it('should return failed result with DecodeError if unsealed cannot be decoded in expected format', async () => {
      when(mockDeviceKeyWorker.keyExists(anything(), anything())).thenResolve(
        true,
      )
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        '{"some": "random", "json": "object"}',
      )

      const { rfc822Header, ...rest } = EntityDataFactory.sealedEmailMessage
      await expect(
        instanceUnderTest.unsealEmailMessage({ rfc822Header, ...rest }),
      ).resolves.toEqual({
        ...rest,
        from: [],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        hasAttachments: false,
        status: {
          type: 'Failed',
          cause: new DecodeError(
            'RFC822 header unable to be parsed as header details',
          ),
        },
        date: undefined,
      })

      verify(mockDeviceKeyWorker.unsealString(anything())).once()
      const [actualInput] = capture(mockDeviceKeyWorker.unsealString).first()
      expect(actualInput).toEqual({
        encrypted: rfc822Header,
        keyId: rest.keyId,
        keyType: KeyType.KeyPair,
      })
    })

    it('should return failed result with KeyNotFoundError if key does not exist', async () => {
      when(mockDeviceKeyWorker.keyExists(anything(), anything())).thenResolve(
        false,
      )

      const { rfc822Header, ...rest } = EntityDataFactory.sealedEmailMessage
      await expect(
        instanceUnderTest.unsealEmailMessage({ rfc822Header, ...rest }),
      ).resolves.toEqual({
        ...rest,
        from: [],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        hasAttachments: false,
        status: {
          type: 'Failed',
          cause: new KeyNotFoundError(),
        },
        date: undefined,
      })
    })
  })

  describe('subscribeToEmailMessages', () => {
    const mockOwnerId = 'owner-id'
    const mockSubscriberId = 'subscriber-id'

    it('calls services correctly', async () => {
      when(mockSubscriptionManager.getWatcher()).thenReturn(null)
      await instanceUnderTest.subscribeToEmailMessages({
        subscriptionId: mockOwnerId,
        ownerId: mockSubscriberId,
        subscriber: {
          emailMessageDeleted(emailMessage: EmailMessage): void {},
          connectionStatusChanged(state: ConnectionState): void {
            return
          },
          emailMessageCreated(emailMessage: EmailMessage): void {},
          emailMessageUpdated(emailMessage: EmailMessage): void {},
        },
      })
      verify(mockSubscriptionManager.subscribe(anything(), anything())).times(3)
      const [actualId, actualSubscriber] = capture(
        mockSubscriptionManager.subscribe,
      ).first()
      expect(actualId).toEqual<typeof actualId>(mockOwnerId)
      verify(mockAppSync.onEmailMessageDeleted(anything())).once()
      const [ownerId] = capture(mockAppSync.onEmailMessageDeleted).first()
      verify(mockSubscriptionManager.getWatcher()).times(6)
      verify(mockSubscriptionManager.setWatcher(anything())).times(3)
      verify(mockSubscriptionManager.setSubscription(anything())).times(3)
      verify(
        mockSubscriptionManager.connectionStatusChanged(
          ConnectionState.Connected,
        ),
      ).times(3)
    })
  })

  describe('cache integration', () => {
    const mockCache = mock<EmailMessageBodyCache>()
    let instanceWithCache: DefaultEmailMessageService
    const body = 'This is the message body'

    beforeEach(() => {
      reset(mockCache)
      instanceWithCache = new DefaultEmailMessageService(
        instance(mockAppSync),
        instance(mockUserClient),
        instance(mockS3Client),
        instance(mockDeviceKeyWorker),
        identityServiceConfig,
        instance(mockEmailCryptoService),
        instance(mockCache),
      )
      when(mockAppSync.getEmailMessage(anything())).thenResolve({
        ...GraphQLDataFactory.sealedEmailMessage,
        owners: [{ id: 'sudoId', issuer: 'sudoplatform.sudoservice' }],
      })
      when(mockS3Client.download(anything())).thenResolve(
        EmailMessageRfc822DataFactory.s3ClientDownloadOutput,
      )
      when(mockDeviceKeyWorker.unsealString(anything())).thenResolve(
        Base64.encodeString('unsealedContent'),
      )
      parseInternetMessageDataSpy.mockResolvedValue({
        from: [{ emailAddress: 'example@example.com' }],
        body,
        attachments: [],
        inlineAttachments: [],
      })
    })

    describe('getEmailMessageWithBody', () => {
      it('returns cached blob without calling S3 on a cache hit', async () => {
        when(mockCache.get(anything())).thenResolve({
          messageId: EmailMessageRfc822DataFactory.getEmailMessageInput.id,
          sudoId: 'sudoId',
          emailAddressId: 'testEmailAddressId',
          sealedBlob: EmailMessageRfc822DataFactory.s3ClientDownloadOutput.body,
          contentEncoding:
            EmailMessageRfc822DataFactory.s3ClientDownloadOutput
              .contentEncoding,
        })

        await instanceWithCache.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        )

        verify(mockCache.get(anything())).once()
        verify(mockS3Client.download(anything())).never()
      })

      it('calls S3 and populates cache on a cache miss', async () => {
        when(mockCache.get(anything())).thenResolve(undefined)

        await instanceWithCache.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        )

        verify(mockS3Client.download(anything())).once()
        verify(mockCache.put(anything())).once()

        const [putArg] = capture(mockCache.put).first()
        expect(putArg.messageId).toBe(
          EmailMessageRfc822DataFactory.getEmailMessageInput.id,
        )
        expect(putArg.sudoId).toBe('sudoId')
        expect(putArg.emailAddressId).toBe('testEmailAddressId')
        expect(putArg.sealedBlob).toBe(
          EmailMessageRfc822DataFactory.s3ClientDownloadOutput.body,
        )
        expect(putArg.contentEncoding).toBe(
          EmailMessageRfc822DataFactory.s3ClientDownloadOutput.contentEncoding,
        )
      })

      it('always calls S3 when no cache is configured', async () => {
        await instanceUnderTest.getEmailMessageWithBody(
          EmailMessageRfc822DataFactory.getEmailMessageInput,
        )

        verify(mockS3Client.download(anything())).once()
        verify(mockCache.get(anything())).never()
        verify(mockCache.put(anything())).never()
      })
    })
  })
})
