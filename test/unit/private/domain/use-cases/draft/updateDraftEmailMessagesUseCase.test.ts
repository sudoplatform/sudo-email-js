/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  anything,
  capture,
  instance,
  mock,
  reset,
  verify,
  when,
} from 'ts-mockito'
import { v4 } from 'uuid'
import { S3Client } from '../../../../../../src/private/data/common/s3Client'
import { EmailAccountService } from '../../../../../../src/private/domain/entities/account/emailAccountService'
import { EmailMessageService } from '../../../../../../src/private/domain/entities/message/emailMessageService'
import { UpdateDraftEmailMessageUseCase } from '../../../../../../src/private/domain/use-cases/draft/updateDraftEmailMessageUseCase'
import {
  AddressNotFoundError,
  InNetworkAddressNotFoundError,
  InvalidEmailContentsError,
  LimitExceededError,
  MessageNotFoundError,
  MessageSizeLimitExceededError,
} from '../../../../../../src/public/errors'
import { stringToArrayBuffer } from '../../../../../../src/private/util/buffer'
import { EntityDataFactory } from '../../../../data-factory/entity'
import { EmailDomainService } from '../../../../../../src/private/domain/entities/emailDomain/emailDomainService'
import { EmailConfigurationDataService } from '../../../../../../src/private/domain/entities/configuration/configurationDataService'
import { EmailCryptoService } from '../../../../../../src/private/domain/entities/secure/emailCryptoService'
import { Rfc822MessageDataProcessor } from '../../../../../../src/private/util/rfc822MessageDataProcessor'
import { EmailMessageRfc822DataFactory } from '../../../../data-factory/emailMessageRfc822Data'
import { PublicKeyFormat } from '@sudoplatform/sudo-common'
import { SecurePackageDataFactory } from '../../../../data-factory/securePackage'
import { EmailAddressDetail } from '../../../../../../src'
import { EmailAddressPublicInfoEntity } from '../../../../../../src/private/domain/entities/account/emailAddressPublicInfoEntity'

describe('UpdateDraftEmailMessageUseCase Test Suite', () => {
  const emailMessageMaxOutboundMessageSize = 9999999
  const mockEmailAccountService = mock<EmailAccountService>()
  const mockEmailMessageService = mock<EmailMessageService>()
  const mockEmailDomainService = mock<EmailDomainService>()
  const mockEmailConfigurationDataService =
    mock<EmailConfigurationDataService>()
  const mockEmailCryptoService = mock<EmailCryptoService>()
  const mockS3Client = mock<S3Client>()

  const parseInternetMessageDataSpy = vi.spyOn(
    Rfc822MessageDataProcessor,
    'parseInternetMessageData',
  )
  const encodeToInternetMessageBufferSpy = vi.spyOn(
    Rfc822MessageDataProcessor,
    'encodeToInternetMessageBuffer',
  )

  let instanceUnderTest: UpdateDraftEmailMessageUseCase
  let emailMessageDetails = EmailMessageRfc822DataFactory.emailMessageDetails()

  beforeEach(() => {
    reset(mockEmailAccountService)
    reset(mockEmailMessageService)
    reset(mockEmailDomainService)
    reset(mockEmailConfigurationDataService)
    reset(mockEmailCryptoService)
    reset(mockS3Client)
    parseInternetMessageDataSpy.mockReset()
    encodeToInternetMessageBufferSpy.mockReset()

    instanceUnderTest = new UpdateDraftEmailMessageUseCase(
      instance(mockEmailAccountService),
      instance(mockEmailMessageService),
      instance(mockEmailDomainService),
      instance(mockEmailConfigurationDataService),
      instance(mockEmailCryptoService),
    )
    when(mockEmailAccountService.get(anything())).thenResolve(
      EntityDataFactory.emailAccount,
    )
    when(mockEmailDomainService.getConfiguredEmailDomains()).thenResolve([
      EntityDataFactory.emailDomain,
    ])
    when(mockEmailConfigurationDataService.getConfigurationData()).thenResolve({
      ...EntityDataFactory.configurationData,
      sendEncryptedEmailEnabled: true,
      emailMessageMaxOutboundMessageSize,
    })
    when(mockEmailMessageService.getDraft(anything())).thenCall((id) =>
      Promise.resolve({
        id,
        updatedAt: new Date(),
        rfc822Data: stringToArrayBuffer('test'),
      }),
    )

    when(mockEmailMessageService.saveDraft(anything())).thenResolve({
      id: '',
      emailAddressId: '',
      updatedAt: new Date(),
    })
    parseInternetMessageDataSpy.mockResolvedValue(emailMessageDetails)
  })

  describe('execute', () => {
    it('completes successfully with expected draft id output', async () => {
      const id = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      const updatedAt = new Date()

      const existingMetadata = {
        'key-id': 'existingKeyId',
        algorithm: 'AES/CBC/PKCS7Padding',
        'wrapped-key': 'existingWrappedKey',
      }
      when(mockEmailMessageService.getDraft(anything())).thenResolve({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt: new Date(),
        rfc822Data,
        metadata: existingMetadata,
      })

      when(mockEmailMessageService.saveDraft(anything())).thenResolve({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt,
      })

      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).resolves.toStrictEqual({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt,
      })

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
      verify(mockEmailMessageService.saveDraft(anything())).once()

      const [actualArgs] = capture(mockEmailMessageService.saveDraft).first()
      expect(actualArgs).toStrictEqual<typeof actualArgs>({
        rfc822Data: rfc822Data,
        senderEmailAddressId,
        id,
        emailAliasId: undefined,
        existingMetadata,
      })
    })

    it('throws AddressNotFound error for non-existent email address input', async () => {
      const id = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      when(mockEmailAccountService.get(anything())).thenThrow(
        new AddressNotFoundError(),
      )
      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).rejects.toThrow(new AddressNotFoundError())

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).never()
      verify(mockEmailConfigurationDataService.getConfigurationData()).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).never()
      verify(mockEmailMessageService.saveDraft(anything())).never()
    })

    it('throws MessageNotFound error for non-existent draft email message input', async () => {
      const id = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      when(mockEmailMessageService.getDraft(anything())).thenThrow(
        new MessageNotFoundError(),
      )
      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).rejects.toThrow(new MessageNotFoundError())

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).never()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(0)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).never()
      verify(mockEmailMessageService.saveDraft(anything())).never()
    })

    it('throws InvalidEmailContentsError if message has prohibited attachments', async () => {
      const messageDetailsWithProhibitedAttachment =
        EmailMessageRfc822DataFactory.emailMessageDetails({
          attachments: [
            {
              ...EntityDataFactory.emailAttachment,
              filename: 'malicious.exe',
            },
          ],
        })
      parseInternetMessageDataSpy.mockResolvedValue(
        messageDetailsWithProhibitedAttachment,
      )
      const id = v4()
      const senderEmailAddressId = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).rejects.toBeInstanceOf(InvalidEmailContentsError)

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).never()
      verify(mockEmailMessageService.saveDraft(anything())).never()
    })

    it('throws LimitExceededError if too many recipients', async () => {
      const to: EmailAddressDetail[] = []
      const publicInfo: EmailAddressPublicInfoEntity[] = []
      for (
        let i = 0;
        i < EntityDataFactory.configurationData.emailMessageRecipientsLimit + 1;
        i++
      ) {
        to.push({
          emailAddress: `recipient${i}@${EntityDataFactory.emailDomain.domain}`,
        })
        publicInfo.push({
          emailAddress: `recipient${i}@${EntityDataFactory.emailDomain.domain}`,
          keyId: `keyId-${v4()}`,
          publicKeyDetails: {
            publicKey: `testPublicKey_${i}`,
            keyFormat: PublicKeyFormat.RSAPublicKey,
            algorithm: 'testAlgorithm',
          },
          enableEncryption: true,
        })
      }
      const messageDetailsWithTooManyRecipients =
        EmailMessageRfc822DataFactory.emailMessageDetails({
          to,
        })
      parseInternetMessageDataSpy.mockResolvedValue(
        messageDetailsWithTooManyRecipients,
      )
      when(mockEmailAccountService.lookupPublicInfo(anything())).thenResolve(
        publicInfo,
      )
      const id = v4()
      const senderEmailAddressId = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).rejects.toBeInstanceOf(LimitExceededError)

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
      verify(mockEmailMessageService.saveDraft(anything())).never()
    })

    it('throws MessageSizeLimitExceededError if message exceeds size limit', async () => {
      const emailMessageMaxOutboundMessageSize = 100
      when(
        mockEmailConfigurationDataService.getConfigurationData(),
      ).thenResolve({
        ...EntityDataFactory.configurationData,
        sendEncryptedEmailEnabled: true,
        emailMessageMaxOutboundMessageSize,
      })

      const mockData = 'a'.repeat(emailMessageMaxOutboundMessageSize + 1)
      const rfc822Data = stringToArrayBuffer(mockData)

      const id = v4()
      const senderEmailAddressId = v4()
      await expect(
        instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
      ).rejects.toBeInstanceOf(MessageSizeLimitExceededError)

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
      verify(mockEmailMessageService.saveDraft(anything())).never()
    })

    it('passes and returns email alias id when provided', async () => {
      const id = v4()
      const rfc822Data = stringToArrayBuffer(v4())
      const senderEmailAddressId = v4()
      const updatedAt = new Date()
      const emailAliasId = v4()

      const existingMetadata = {
        'key-id': 'existingKeyId',
        algorithm: 'AES/CBC/PKCS7Padding',
        'wrapped-key': 'existingWrappedKey',
      }
      when(mockEmailMessageService.getDraft(anything())).thenResolve({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt,
        rfc822Data,
        emailAliasId,
        metadata: existingMetadata,
      })

      when(mockEmailMessageService.saveDraft(anything())).thenResolve({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt,
        emailAliasId,
      })

      await expect(
        instanceUnderTest.execute({
          id,
          senderEmailAddressId,
          rfc822Data,
          emailAliasId,
        }),
      ).resolves.toStrictEqual({
        id,
        emailAddressId: senderEmailAddressId,
        updatedAt,
        emailAliasId,
      })

      verify(mockEmailAccountService.get(anything())).once()
      verify(mockEmailMessageService.getDraft(anything())).once()
      verify(mockEmailConfigurationDataService.getConfigurationData()).once()
      expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
      verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
      verify(mockEmailMessageService.saveDraft(anything())).once()

      const [actualArgs] = capture(mockEmailMessageService.saveDraft).first()
      expect(actualArgs).toStrictEqual<typeof actualArgs>({
        rfc822Data: rfc822Data,
        senderEmailAddressId,
        id,
        emailAliasId,
        existingMetadata,
      })
    })

    describe('E2EE path', () => {
      const senderAddress = `sender@${EntityDataFactory.emailDomain.domain}`
      const recipientAddress = `recipient@${EntityDataFactory.emailDomain.domain}`
      const mockEncryptedData = stringToArrayBuffer('mockEncryptedData')
      const mockDecryptedData = stringToArrayBuffer('mockDecryptedData')
      beforeEach(() => {
        emailMessageDetails = EmailMessageRfc822DataFactory.emailMessageDetails(
          {
            from: [{ emailAddress: senderAddress }],
            to: [{ emailAddress: recipientAddress }],
          },
        )
        parseInternetMessageDataSpy.mockResolvedValue(emailMessageDetails)
        when(mockEmailAccountService.lookupPublicInfo(anything())).thenResolve([
          {
            emailAddress: senderAddress,
            keyId: 'testKeyId',
            publicKeyDetails: {
              publicKey: 'testPublicKey',
              keyFormat: PublicKeyFormat.RSAPublicKey,
              algorithm: 'testAlgorithm',
            },
            enableEncryption: true,
          },
          {
            emailAddress: recipientAddress,
            keyId: 'testKeyId_2',
            publicKeyDetails: {
              publicKey: 'testPublicKey_2',
              keyFormat: PublicKeyFormat.SPKI,
              algorithm: 'testAlgorithm_2',
            },
            enableEncryption: true,
          },
        ])
        when(
          mockEmailCryptoService.encrypt(anything(), anything()),
        ).thenResolve(SecurePackageDataFactory.securePackage())
        encodeToInternetMessageBufferSpy
          .mockReturnValueOnce(mockEncryptedData)
          .mockReturnValue(mockDecryptedData)
      })

      it('returns expected id and calls appropriate functions for successful E2EE save draft', async () => {
        const id = v4()
        const senderEmailAddressId = v4()
        const updatedAt = new Date()
        const rfc822Data = stringToArrayBuffer(v4())
        when(mockEmailMessageService.saveDraft(anything())).thenResolve({
          id,
          emailAddressId: senderEmailAddressId,
          updatedAt,
        })

        const result = await instanceUnderTest.execute({
          id,
          senderEmailAddressId,
          rfc822Data,
        })

        expect(result).toStrictEqual({
          id,
          emailAddressId: senderEmailAddressId,
          updatedAt,
        })

        verify(mockEmailAccountService.get(anything())).once()
        verify(mockEmailMessageService.getDraft(anything())).once()
        verify(mockEmailConfigurationDataService.getConfigurationData()).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
        verify(mockEmailAccountService.lookupPublicInfo(anything())).once()
        verify(mockEmailCryptoService.encrypt(anything(), anything())).once()
        expect(encodeToInternetMessageBufferSpy).toHaveBeenCalledTimes(2)
        verify(mockEmailMessageService.saveDraft(anything())).once()

        const [actualArgs] = capture(mockEmailMessageService.saveDraft).first()

        expect(actualArgs).toStrictEqual<typeof actualArgs>({
          rfc822Data: mockDecryptedData,
          senderEmailAddressId,
          id,
          emailAliasId: undefined,
          existingMetadata: undefined,
        })
      })

      it('throws LimitExceededError if too many encrypted recipients', async () => {
        const to: EmailAddressDetail[] = []
        const publicInfo: EmailAddressPublicInfoEntity[] = []
        for (
          let i = 0;
          i <
          EntityDataFactory.configurationData
            .encryptedEmailMessageRecipientsLimit +
            1;
          i++
        ) {
          to.push({
            emailAddress: `recipient${i}@${EntityDataFactory.emailDomain.domain}`,
          })
          publicInfo.push({
            emailAddress: `recipient${i}@${EntityDataFactory.emailDomain.domain}`,
            keyId: `keyId-${v4()}`,
            publicKeyDetails: {
              publicKey: `testPublicKey_${i}`,
              keyFormat: PublicKeyFormat.RSAPublicKey,
              algorithm: 'testAlgorithm',
            },
            enableEncryption: true,
          })
        }
        when(mockEmailAccountService.lookupPublicInfo(anything())).thenResolve(
          publicInfo,
        )
        const messageDetailsWithTooManyRecipients =
          EmailMessageRfc822DataFactory.emailMessageDetails({
            from: [{ emailAddress: senderAddress }],
            to,
          })
        parseInternetMessageDataSpy.mockResolvedValue(
          messageDetailsWithTooManyRecipients,
        )
        const id = v4()
        const senderEmailAddressId = v4()
        const updatedAt = new Date()
        const rfc822Data = stringToArrayBuffer(v4())
        when(mockEmailMessageService.saveDraft(anything())).thenResolve({
          id,
          emailAddressId: senderEmailAddressId,
          updatedAt,
        })
        await expect(
          instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
        ).rejects.toBeInstanceOf(LimitExceededError)

        verify(mockEmailAccountService.get(anything())).once()
        verify(mockEmailMessageService.getDraft(anything())).once()
        verify(mockEmailConfigurationDataService.getConfigurationData()).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
        verify(mockEmailAccountService.lookupPublicInfo(anything())).once()
        verify(mockEmailCryptoService.encrypt(anything(), anything())).never()
        expect(encodeToInternetMessageBufferSpy).toHaveBeenCalledTimes(0)
        verify(mockEmailMessageService.saveDraft(anything())).never()
      })

      it('throws InNetworkAddressNotFoundError if no public key for recipient', async () => {
        when(mockEmailAccountService.lookupPublicInfo(anything())).thenResolve([
          {
            emailAddress: senderAddress,
            keyId: 'testKeyId',
            publicKeyDetails: {
              publicKey: 'testPublicKey',
              keyFormat: PublicKeyFormat.RSAPublicKey,
              algorithm: 'testAlgorithm',
            },
            enableEncryption: true,
          },
        ])
        const id = v4()
        const senderEmailAddressId = v4()
        const updatedAt = new Date()
        const rfc822Data = stringToArrayBuffer(v4())
        when(mockEmailMessageService.saveDraft(anything())).thenResolve({
          id,
          emailAddressId: senderEmailAddressId,
          updatedAt,
        })
        await expect(
          instanceUnderTest.execute({ id, senderEmailAddressId, rfc822Data }),
        ).rejects.toBeInstanceOf(InNetworkAddressNotFoundError)

        verify(mockEmailAccountService.get(anything())).once()
        verify(mockEmailMessageService.getDraft(anything())).once()
        verify(mockEmailConfigurationDataService.getConfigurationData()).once()
        expect(parseInternetMessageDataSpy).toHaveBeenCalledTimes(1)
        verify(mockEmailDomainService.getConfiguredEmailDomains()).once()
        verify(mockEmailAccountService.lookupPublicInfo(anything())).once()
        verify(mockEmailCryptoService.encrypt(anything(), anything())).never()
        expect(encodeToInternetMessageBufferSpy).toHaveBeenCalledTimes(0)
        verify(mockEmailMessageService.saveDraft(anything())).never()
      })
    })
  })
})
