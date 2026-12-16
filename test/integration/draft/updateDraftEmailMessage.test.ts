/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultLogger, SudoKeyManager } from '@sudoplatform/sudo-common'
import { Sudo, SudoProfilesClient } from '@sudoplatform/sudo-profiles'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import { v4 } from 'uuid'
import {
  AddressNotFoundError,
  DraftEmailMessage,
  DraftEmailMessageMetadata,
  MessageSizeLimitExceededError,
  EmailAddress,
  MessageNotFoundError,
  SudoEmailClient,
} from '../../../src'
import { delay } from '../../util/delay'
import {
  emailAliasesEnabled,
  setupEmailClient,
  teardown,
} from '../util/emailClientLifecycle'
import { provisionEmailAddress } from '../util/provisionEmailAddress'
import { Rfc822MessageDataProcessor } from '../../../src/private/util/rfc822MessageDataProcessor'
import { arrayBufferToString } from '../../../src/private/util/buffer'
import { provisionEmailAlias } from '../util/provisionEmailAlias'
import { S3Client } from '../../../src/private/data/common/s3Client'
import { overwriteDraftAsLegacyFormat } from '../util/legacyDraftMessage'

describe('SudoEmailClient updateDraftEmailMessage Test Suite', () => {
  const log = new DefaultLogger('SudoEmailClientIntegrationTests')

  let instanceUnderTest: SudoEmailClient
  let profilesClient: SudoProfilesClient
  let userClient: SudoUserClient
  let sudo: Sudo
  let sudoOwnershipProofToken: string
  let runAliasTests: boolean = false
  let s3Client: S3Client
  let emailKeyManager: SudoKeyManager

  let emailAddress: EmailAddress
  let draftMetadata: DraftEmailMessageMetadata[] = []

  beforeEach(async () => {
    const result = await setupEmailClient(log)
    instanceUnderTest = result.emailClient
    profilesClient = result.profilesClient
    userClient = result.userClient
    sudo = result.sudo
    sudoOwnershipProofToken = result.ownershipProofToken
    runAliasTests = await emailAliasesEnabled(instanceUnderTest)
    s3Client = result.s3Client
    emailKeyManager = result.keyManagers.email

    emailAddress = await provisionEmailAddress(
      sudoOwnershipProofToken,
      instanceUnderTest,
    )
  })

  afterEach(async () => {
    const draftIds = draftMetadata.map((m) => m.id)
    await instanceUnderTest.deleteDraftEmailMessages({
      ids: draftIds,
      emailAddressId: emailAddress.id,
    })
    draftMetadata = []
    await teardown(
      { emailAddresses: [emailAddress], sudos: [sudo] },
      { emailClient: instanceUnderTest, profilesClient, userClient },
    )
  })

  it('updates an out-network draft successfully', async () => {
    const body = 'Hello, World'
    const draftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body,
        attachments: [],
      })
    const metadata = await instanceUnderTest.createDraftEmailMessage({
      rfc822Data: draftBuffer,
      senderEmailAddressId: emailAddress.id,
    })

    await delay(1000)

    draftMetadata.push(metadata)
    const updatedBody = 'Goodbye, World'
    const updatedDraftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: updatedBody,
        attachments: [],
      })
    const updatedMetadata = await instanceUnderTest.updateDraftEmailMessage({
      id: metadata.id,
      rfc822Data: updatedDraftBuffer,
      senderEmailAddressId: emailAddress.id,
    })
    expect(updatedMetadata.id).toEqual(metadata.id)
    expect(updatedMetadata.updatedAt.getTime()).toBeGreaterThan(
      metadata.updatedAt.getTime(),
    )

    const draftRes = await instanceUnderTest.getDraftEmailMessage({
      id: metadata.id,
      emailAddressId: emailAddress.id,
    })

    expect(draftRes).toEqual<DraftEmailMessage>({
      ...metadata,
      updatedAt: updatedMetadata.updatedAt,
      rfc822Data: draftBuffer,
    })

    const draftResDataStr = arrayBufferToString(draftRes!.rfc822Data)
    expect(draftResDataStr).toContain(updatedBody)
    expect(draftResDataStr).toContain(emailAddress.emailAddress)
  })

  it('updates an in-network draft successfully', async () => {
    const recipientAddress = await provisionEmailAddress(
      sudoOwnershipProofToken,
      instanceUnderTest,
    )
    const body = 'Hello, World'
    const draftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [{ emailAddress: recipientAddress.emailAddress }],
        cc: [],
        bcc: [],
        replyTo: [],
        body,
        attachments: [],
      })
    const metadata = await instanceUnderTest.createDraftEmailMessage({
      rfc822Data: draftBuffer,
      senderEmailAddressId: emailAddress.id,
    })

    await delay(1000)

    draftMetadata.push(metadata)
    const updatedBody = 'Goodbye, World'
    const updatedDraftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [{ emailAddress: recipientAddress.emailAddress }],
        cc: [],
        bcc: [],
        replyTo: [],
        body: updatedBody,
        attachments: [],
      })
    const updatedMetadata = await instanceUnderTest.updateDraftEmailMessage({
      id: metadata.id,
      rfc822Data: updatedDraftBuffer,
      senderEmailAddressId: emailAddress.id,
    })
    expect(updatedMetadata.id).toEqual(metadata.id)
    expect(updatedMetadata.updatedAt.getTime()).toBeGreaterThan(
      metadata.updatedAt.getTime(),
    )

    const draftRes = await instanceUnderTest.getDraftEmailMessage({
      id: metadata.id,
      emailAddressId: emailAddress.id,
    })

    expect(draftRes).toEqual<DraftEmailMessage>({
      ...metadata,
      updatedAt: updatedMetadata.updatedAt,
      rfc822Data: draftBuffer,
    })

    const draftResDataStr = arrayBufferToString(draftRes!.rfc822Data)
    expect(draftResDataStr).toContain(updatedBody)
    expect(draftResDataStr).toContain(emailAddress.emailAddress)
  })

  it('throws an error if a non-existent draft message id is given', async () => {
    const draftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: 'Hello, World',
        attachments: [],
      })
    await expect(
      instanceUnderTest.updateDraftEmailMessage({
        id: v4(),
        rfc822Data: draftBuffer,
        senderEmailAddressId: emailAddress.id,
      }),
    ).rejects.toThrow(MessageNotFoundError)
  })
  it('throws an error if an non-existent email address id is given', async () => {
    const draftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: 'Hello, World',
        attachments: [],
      })
    const metadata = await instanceUnderTest.createDraftEmailMessage({
      rfc822Data: draftBuffer,
      senderEmailAddressId: emailAddress.id,
    })
    draftMetadata.push(metadata)

    const updatedDraftBuffer =
      Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: 'Goodbye, World',
        attachments: [],
      })
    await expect(
      instanceUnderTest.updateDraftEmailMessage({
        id: metadata.id,
        rfc822Data: updatedDraftBuffer,
        senderEmailAddressId: v4(),
      }),
    ).rejects.toThrow(AddressNotFoundError)
  })

  describe('throws MessageSizeLimitExceededError for updated outbound emails exceeding max message size with', () => {
    const defaultBody = 'Hello world'

    const pdfAttachment = {
      mimeType: 'application/pdf',
      filename: 'attachment-1.pdf',
      data: Buffer.from(
        '0'.repeat(
          50000000, // 50 MB
        ),
      ).toString('base64'),
      inlineAttachment: false,
    }

    const imageAttachment = {
      mimeType: 'image/jpeg',
      filename: 'attachment-2.jpeg',
      data: Buffer.from(
        '0'.repeat(
          50000000, // 50 MB
        ),
      ).toString('base64'),
      inlineAttachment: false,
    }

    it('body that exceeds max message size', async () => {
      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('attached attachments each exceeding the max message size', async () => {
      const pdf = {
        ...pdfAttachment,
        inlineAttachment: false,
      }

      const image = {
        ...imageAttachment,
        inlineAttachment: false,
      }

      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [pdf, image],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('inline attachments each exceeding the max message size', async () => {
      const pdf = {
        ...pdfAttachment,
        inlineAttachment: true,
      }

      const image = {
        ...imageAttachment,
        inlineAttachment: true,
      }

      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [pdf, image],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('inline attachments each exceeding the max message size', async () => {
      const pdf = {
        ...pdfAttachment,
        inlineAttachment: true,
      }

      const image = {
        ...imageAttachment,
        inlineAttachment: true,
      }

      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [pdf, image],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('inline and attached attachments each exceeding the max message size', async () => {
      const pdf = {
        ...pdfAttachment,
        inlineAttachment: true,
      }

      const image = {
        ...imageAttachment,
        inlineAttachment: false,
      }

      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [pdf, image],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })

    it('body, inline and attached attachments each exceeding the max message size', async () => {
      const pdf = {
        ...pdfAttachment,
        inlineAttachment: true,
      }

      const image = {
        ...imageAttachment,
        inlineAttachment: true,
      }

      const message = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: emailAddress.emailAddress }],
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        body: defaultBody,
        attachments: [],
      })

      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: message,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      const largeBody = '0'.repeat(
        (await instanceUnderTest.getConfigurationData())
          .emailMessageMaxOutboundMessageSize,
      )
      const updatedMessage =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: largeBody,
          attachments: [pdf, image],
        })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          senderEmailAddressId: emailAddress.id,
          rfc822Data: updatedMessage,
        }),
      ).rejects.toThrow(MessageSizeLimitExceededError)
    })
  })

  describe('Email Alias Tests', () => {
    it('updates a draft associated with an email alias successfully', async ({
      skip,
    }) => {
      skip(runAliasTests === false, 'Email alias tests are disabled')
      const emailAlias = await provisionEmailAlias(
        sudoOwnershipProofToken,
        instanceUnderTest,
        {
          realAddress: emailAddress.emailAddress,
        },
      )

      const body = 'Hello, World'
      const draftBuffer =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAlias.aliasAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body,
          attachments: [],
          subject: 'draft subject',
        })
      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: draftBuffer,
        senderEmailAddressId: emailAddress.id,
        emailAliasId: emailAlias.id,
      })
      draftMetadata.push(metadata)

      const updatedBody = 'Goodbye, World'
      const updatedDraftBuffer =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAlias.aliasAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: updatedBody,
          attachments: [],
          subject: 'draft subject',
        })
      const updatedMetadata = await instanceUnderTest.updateDraftEmailMessage({
        id: metadata.id,
        rfc822Data: updatedDraftBuffer,
        senderEmailAddressId: emailAddress.id,
        emailAliasId: emailAlias.id,
      })
      expect(updatedMetadata.id).toEqual(metadata.id)

      const draftRes = await instanceUnderTest.getDraftEmailMessage({
        id: metadata.id,
        emailAddressId: emailAddress.id,
        emailAliasId: emailAlias.id,
      })

      expect(draftRes).toEqual<DraftEmailMessage>({
        ...metadata,
        updatedAt: updatedMetadata.updatedAt,
        rfc822Data: draftBuffer,
        emailAliasId: emailAlias.id,
      })

      const draftResDataStr = arrayBufferToString(draftRes!.rfc822Data)
      expect(draftResDataStr).toContain(updatedBody)
      expect(draftResDataStr).toContain(emailAlias.aliasAddress)
    })

    it('throws an error if a alias id is passed for a draft that did not have one', async ({
      skip,
    }) => {
      skip(runAliasTests === false, 'Email alias tests are disabled')
      const draftBuffer =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: 'Hello, World',
          attachments: [],
          subject: 'draft subject',
        })
      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: draftBuffer,
        senderEmailAddressId: emailAddress.id,
      })

      await expect(
        instanceUnderTest.updateDraftEmailMessage({
          id: metadata.id,
          rfc822Data: draftBuffer,
          senderEmailAddressId: emailAddress.id,
          emailAliasId: v4(),
        }),
      ).rejects.toThrow(MessageNotFoundError)
    })
  })

  describe('legacy drafts sealed with the device key', () => {
    it('upgrades the draft to a per-draft key on update', async () => {
      const body = 'Hello from a legacy draft'
      const draftBuffer =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body,
          attachments: [],
        })
      const metadata = await instanceUnderTest.createDraftEmailMessage({
        rfc822Data: draftBuffer,
        senderEmailAddressId: emailAddress.id,
      })
      draftMetadata.push(metadata)

      // Rewrite the draft's S3 object as if it had been sealed directly with
      // the device key, as drafts were before per-draft keys existed.
      await overwriteDraftAsLegacyFormat({
        userClient,
        keyManager: emailKeyManager,
        s3Client,
        emailAddressId: emailAddress.id,
        id: metadata.id,
        rfc822Data: draftBuffer,
      })

      const updatedBody = 'Goodbye from an upgraded draft'
      const updatedDraftBuffer =
        Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
          from: [{ emailAddress: emailAddress.emailAddress }],
          to: [],
          cc: [],
          bcc: [],
          replyTo: [],
          body: updatedBody,
          attachments: [],
        })
      const updatedMetadata = await instanceUnderTest.updateDraftEmailMessage({
        id: metadata.id,
        rfc822Data: updatedDraftBuffer,
        senderEmailAddressId: emailAddress.id,
      })
      expect(updatedMetadata.id).toEqual(metadata.id)

      const draftRes = await instanceUnderTest.getDraftEmailMessage({
        id: metadata.id,
        emailAddressId: emailAddress.id,
      })

      expect(draftRes).toEqual<DraftEmailMessage>({
        ...metadata,
        updatedAt: updatedMetadata.updatedAt,
        rfc822Data: updatedDraftBuffer,
      })

      const draftResDataStr = arrayBufferToString(draftRes!.rfc822Data)
      expect(draftResDataStr).toContain(updatedBody)

      // And the upgraded draft can still be scheduled afterwards.
      const sendAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
      const scheduleResult = await instanceUnderTest.scheduleSendDraftMessage({
        id: metadata.id,
        emailAddressId: emailAddress.id,
        sendAt,
      })
      expect(scheduleResult.id).toEqual(metadata.id)

      await instanceUnderTest.cancelScheduledDraftMessage({
        id: metadata.id,
        emailAddressId: emailAddress.id,
      })
    })
  })
})
