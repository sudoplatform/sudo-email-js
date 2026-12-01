/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DefaultLogger,
  KeyNotFoundError,
  ListOperationResultStatus,
} from '@sudoplatform/sudo-common'
import { Sudo, SudoProfilesClient } from '@sudoplatform/sudo-profiles'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import { v4 } from 'uuid'
import waitForExpect from 'wait-for-expect'
import {
  BatchOperationResultStatus,
  ConfigurationData,
  Direction,
  EmailAddress,
  EmailFolder,
  EmailAlias,
  EncryptionStatus,
  InvalidArgumentError,
  ListEmailMessagesFilter,
  MailboxType,
  SendEmailMessageResult,
  SudoEmailClient,
} from '../../../src'
import { EmailMessageDetails } from '../../../src/private/util/rfc822MessageDataProcessor'
import { EmailMessageDateRange } from '../../../src/public/typings/emailMessageDateRange'
import { SortOrder } from '../../../src/public/typings/sortOrder'
import { setupEmailClient, teardown } from '../util/emailClientLifecycle'
import { getFolderByName } from '../util/folder'
import {
  generateSafeLocalPart,
  provisionEmailAddress,
} from '../util/provisionEmailAddress'
import { provisionEmailAlias } from '../util/provisionEmailAlias'
import { readAllPages } from '../util/paginator'
import { sendRawEmailMessage } from '../util/emailMessage'
import { getEmailServiceConfig } from '../../../src/private/data/common/config'

describe('SudoEmailClient ListEmailMessages Test Suite', () => {
  const log = new DefaultLogger('SudoEmailClientIntegrationTests')

  let instanceUnderTest: SudoEmailClient
  let profilesClient: SudoProfilesClient
  let userClient: SudoUserClient
  let sudo: Sudo
  let sudoOwnershipProofToken: string

  let senderAddress: EmailAddress
  let receiverAddress: EmailAddress
  let inboxFolder: EmailFolder

  let messageDetails: EmailMessageDetails
  const totalMessagesSent = 2
  let sendResult: SendEmailMessageResult | undefined
  const oneClickUrlUnsub = `https://example.com/u?id=123abc`
  const mailtoUnsub = 'mailto:unsub@example.com'

  let beforeEachComplete = false

  function expectSetupComplete() {
    expect({ beforeEachComplete }).toEqual({ beforeEachComplete: true })
  }

  describe('listEmailMessages', () => {
    beforeAll(async () => {
      const result = await setupEmailClient(log)
      instanceUnderTest = result.emailClient
      profilesClient = result.profilesClient
      userClient = result.userClient
      sudo = result.sudo
      sudoOwnershipProofToken = result.ownershipProofToken
      const emailServiceConfig = getEmailServiceConfig()
      senderAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-sender') },
      )
      receiverAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-receiver') },
      )
      for (let i = 0; i < totalMessagesSent; i++) {
        const subjectRandomizer = v4()
        const bodyRandomizer = v4()

        messageDetails = {
          from: [{ emailAddress: senderAddress.emailAddress }],
          to: [{ emailAddress: receiverAddress.emailAddress }],
          cc: [],
          bcc: [],
          replyTo: [{ emailAddress: senderAddress.emailAddress }],
          subject: 'Important Subject ' + subjectRandomizer,
          body: 'Hello, World ' + bodyRandomizer,
          attachments: [],
          encryptionStatus: EncryptionStatus.ENCRYPTED,
        }

        if (i % 2 === 0) {
          sendResult = await instanceUnderTest.sendEmailMessage({
            senderEmailAddressId: senderAddress.id,
            emailMessageHeader: {
              from: messageDetails.from[0],
              to: messageDetails.to ?? [],
              cc: messageDetails.cc ?? [],
              bcc: messageDetails.bcc ?? [],
              replyTo: messageDetails.replyTo ?? [],
              subject: messageDetails.subject ?? '',
            },
            body: messageDetails.body ?? 'Hello, World',
            attachments: messageDetails.attachments ?? [],
            inlineAttachments: messageDetails.inlineAttachments ?? [],
          })
        } else {
          messageDetails.subject = `Unsubscribable ${subjectRandomizer}`
          const rfc822 = [
            `From: ${messageDetails.from[0].emailAddress}`,
            `To: ${messageDetails.to![0].emailAddress}`,
            `Subject: ${messageDetails.subject}`,
            `Date: ${new Date().toUTCString()}`,
            `List-Unsubscribe: <${mailtoUnsub}>, <${oneClickUrlUnsub}>`,
            'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            '',
            messageDetails.body,
          ].join('\r\n')
          await sendRawEmailMessage(
            senderAddress.id,
            rfc822,
            senderAddress.identityId,
            emailServiceConfig.transientBucket,
            emailServiceConfig.region,
            result.s3Client,
            result.apiClient,
          )
        }
      }

      const folder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: receiverAddress.id,
        folderName: 'INBOX',
      })
      expect(folder).toBeDefined()
      if (!folder) {
        assert.fail('Unable to get INBOX folder in setup')
      }

      inboxFolder = folder

      await waitForExpect(async () => {
        const messagesList =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder.id,
          })

        expect(messagesList.status).toEqual(ListOperationResultStatus.Success)
        if (messagesList.status !== ListOperationResultStatus.Success) {
          assert.fail(`result status unexpectedly not Success`)
        }
        expect(messagesList.items).toHaveLength(2)
      })
      beforeEachComplete = true
    })

    afterAll(async () => {
      beforeEachComplete = false

      await teardown(
        { emailAddresses: [senderAddress, receiverAddress], sudos: [sudo] },
        { emailClient: instanceUnderTest, profilesClient, userClient },
      )
    })

    it('lists expected email messages', async () => {
      expectSetupComplete()

      // Set up callback to track sign-in guard behavior
      let callbackExecuted = false
      instanceUnderTest.setSignInCallback({
        signIn: async () => {
          callbackExecuted = true
        },
      })

      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              nextToken,
            }),
          )

          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent * 2)
          const inbound = messages.items.filter(
            (message) => message.direction === Direction.Inbound,
          )
          const outbound = messages.items.filter(
            (message) => message.direction === Direction.Outbound,
          )
          expect(outbound).toHaveLength(totalMessagesSent)
          expect(outbound[0].from).toEqual(messageDetails.from)
          expect(outbound[0].to).toEqual(messageDetails.to)
          expect(outbound[0].hasAttachments).toEqual(false)
          expect(outbound[0].size).toBeGreaterThan(0)

          expect(inbound).toHaveLength(totalMessagesSent)
          expect(inbound[0].from).toEqual(messageDetails.from)
          expect(inbound[0].to).toEqual(messageDetails.to)
          expect(inbound[0].hasAttachments).toEqual(false)
          expect(inbound[0].size).toBeGreaterThan(0)
          expect(inbound[0].encryptionStatus).toEqual(
            inbound[0].subject?.includes('Unsubscribable')
              ? EncryptionStatus.UNENCRYPTED
              : EncryptionStatus.ENCRYPTED,
          )
        },
        10000,
        1000,
      )

      // Verify that ensureSignedIn was called (callback should not execute in normal flow)
      // Since user is already signed in during integration tests, callback should not be called
      expect(callbackExecuted).toBe(false)
    })

    it('lists expected email messages respecting limit', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages = await instanceUnderTest.listEmailMessages({
            limit: 1,
          })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeTruthy()
          expect(messages.items).toHaveLength(1)
        },
        10000,
        1000,
      )
    })

    it('should return unsubscribe headers when available', async () => {
      expectSetupComplete()

      await waitForExpect(async () => {
        const listResult = await instanceUnderTest.listEmailMessages({})
        if (listResult.status !== ListOperationResultStatus.Success) {
          expect.fail(`Unexpected non-success result ${listResult.status}`)
        }
        const messages = listResult.items
        for (const message of messages) {
          if (message.subject?.includes('Unsubscribable')) {
            expect(message.unsubscribe?.mailto).toContain(mailtoUnsub)
            expect(message.unsubscribe?.oneClickUrl).toContain(oneClickUrlUnsub)
          } else {
            expect(message.unsubscribe).toBeFalsy()
          }
        }
      })
    })

    it('lists expected email messages respecting sortDate date range', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: senderAddress.createdAt,
          endDate: new Date(senderAddress.createdAt.getTime() + 100000),
        },
      }

      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              dateRange,
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(4)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        20000,
        1000,
      )
    })

    it('lists expected email messages respecting updatedAt date range', async () => {
      expectSetupComplete()

      // List all inbound messages
      let inboundMessageIds: string[] = []
      await waitForExpect(
        async () => {
          const allMessages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              nextToken,
            }),
          )
          if (allMessages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${allMessages}`)
          }
          expect(allMessages.items).toHaveLength(4)

          inboundMessageIds = allMessages.items
            .filter((m) => m.direction == Direction.Inbound)
            .map((m) => m.id)
        },
        20000,
        1000,
      )

      // Update each inbound message's seen flag subsequently updating the modified date
      const timestamp = new Date()
      await waitForExpect(async () => {
        await expect(
          instanceUnderTest.updateEmailMessages({
            ids: inboundMessageIds,
            values: { seen: true },
          }),
        ).resolves.toMatchObject({ status: BatchOperationResultStatus.Success })
      })

      // List the newly updated email messages
      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              dateRange: {
                updatedAt: {
                  startDate: timestamp,
                  endDate: new Date(timestamp.getTime() + 100000),
                },
              },
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(2)
        },
        20000,
        1000,
      )
    })

    it('returns empty list for out of range sort date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              dateRange: {
                sortDate: {
                  startDate: sudo.createdAt,
                  endDate: senderAddress.createdAt,
                },
              },
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('returns empty list for out of range updatedAt date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              dateRange: {
                updatedAt: {
                  startDate: sudo.createdAt,
                  endDate: senderAddress.createdAt,
                },
              },
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('should throw for multiple date ranges specified', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessages({
          dateRange: {
            sortDate: {
              startDate: senderAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
            updatedAt: {
              startDate: senderAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for sortDate date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessages({
          dateRange: {
            sortDate: {
              startDate: new Date(senderAddress.createdAt.getTime() + 100000),
              endDate: senderAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for updatedAt date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessages({
          dateRange: {
            updatedAt: {
              startDate: new Date(senderAddress.createdAt.getTime() + 100000),
              endDate: senderAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('lists expected email messages in ascending order', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: senderAddress.createdAt,
          endDate: new Date(senderAddress.createdAt.getTime() + 100000),
        },
      }
      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              dateRange,
              sortOrder: SortOrder.Asc,
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(4)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeLessThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        30000,
        1000,
      )
    })

    it('lists expected email messages in descending order', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              sortOrder: SortOrder.Desc,
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(4)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        30000,
        1000,
      )
    })

    it('should return partial result', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const keyArchive = await instanceUnderTest.exportKeys()
          await instanceUnderTest.reset()
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              nextToken,
            }),
          )
          expect(messages.status).toStrictEqual(
            ListOperationResultStatus.Partial,
          )
          if (messages.status !== ListOperationResultStatus.Partial) {
            assert.fail(`Expect result not returned: ${messages}`)
          }

          expect(messages.items).toHaveLength(0)
          expect(messages.failed).toHaveLength(totalMessagesSent * 2)
          const inbound = messages.failed.filter(
            (message) => message.item.direction === Direction.Inbound,
          )
          const outbound = messages.failed.filter(
            (message) => message.item.direction === Direction.Outbound,
          )
          expect(outbound).toHaveLength(totalMessagesSent)
          expect(inbound).toHaveLength(totalMessagesSent)

          expect(outbound[0].cause).toBeInstanceOf(KeyNotFoundError)
          expect(inbound[0].cause).toBeInstanceOf(KeyNotFoundError)
          await instanceUnderTest.importKeys(keyArchive)
        },
        20000,
        1000,
      )
    })

    it('should respect includeDeletedMessages flag', async () => {
      expectSetupComplete()
      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              sortOrder: SortOrder.Desc,
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(totalMessagesSent * 2)
        },
        30000,
        1000,
      )
      await expect(
        instanceUnderTest.deleteEmailMessage(sendResult!.id),
      ).resolves.toEqual({ id: sendResult!.id })
      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(totalMessagesSent * 2 - 1)
        },
        30000,
        1000,
      )
      await waitForExpect(
        async () => {
          const messages = await readAllPages((nextToken?: string) =>
            instanceUnderTest.listEmailMessages({
              includeDeletedMessages: true,
              nextToken,
            }),
          )
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.items).toHaveLength(totalMessagesSent * 2)
        },
        30000,
        1000,
      )
    })
  })

  describe('listEmailMessagesForEmailAddressId', () => {
    beforeAll(async () => {
      const result = await setupEmailClient(log)
      instanceUnderTest = result.emailClient
      profilesClient = result.profilesClient
      userClient = result.userClient
      sudo = result.sudo
      sudoOwnershipProofToken = result.ownershipProofToken
      const emailServiceConfig = getEmailServiceConfig()
      senderAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-sender') },
      )
      receiverAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-receiver') },
      )
      for (let i = 0; i < totalMessagesSent; i++) {
        const subjectRandomizer = v4()
        const bodyRandomizer = v4()

        messageDetails = {
          from: [{ emailAddress: senderAddress.emailAddress }],
          to: [{ emailAddress: receiverAddress.emailAddress }],
          cc: [],
          bcc: [],
          replyTo: [{ emailAddress: senderAddress.emailAddress }],
          subject: 'Important Subject ' + subjectRandomizer,
          body: 'Hello, World ' + bodyRandomizer,
          attachments: [],
          encryptionStatus: EncryptionStatus.ENCRYPTED,
        }

        if (i % 2 === 0) {
          sendResult = await instanceUnderTest.sendEmailMessage({
            senderEmailAddressId: senderAddress.id,
            emailMessageHeader: {
              from: messageDetails.from[0],
              to: messageDetails.to ?? [],
              cc: messageDetails.cc ?? [],
              bcc: messageDetails.bcc ?? [],
              replyTo: messageDetails.replyTo ?? [],
              subject: messageDetails.subject ?? '',
            },
            body: messageDetails.body ?? 'Hello, World',
            attachments: messageDetails.attachments ?? [],
            inlineAttachments: messageDetails.inlineAttachments ?? [],
          })
        } else {
          messageDetails.subject = `Unsubscribable ${subjectRandomizer}`
          const rfc822 = [
            `From: ${messageDetails.from[0].emailAddress}`,
            `To: ${messageDetails.to![0].emailAddress}`,
            `Subject: ${messageDetails.subject}`,
            `Date: ${new Date().toUTCString()}`,
            `List-Unsubscribe: <${mailtoUnsub}>, <${oneClickUrlUnsub}>`,
            'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            '',
            messageDetails.body,
          ].join('\r\n')
          await sendRawEmailMessage(
            senderAddress.id,
            rfc822,
            senderAddress.identityId,
            emailServiceConfig.transientBucket,
            emailServiceConfig.region,
            result.s3Client,
            result.apiClient,
          )
        }
      }

      const folder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: receiverAddress.id,
        folderName: 'INBOX',
      })
      expect(folder).toBeDefined()
      if (!folder) {
        assert.fail('Unable to get INBOX folder in setup')
      }

      inboxFolder = folder

      await waitForExpect(async () => {
        const messagesList =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder.id,
          })

        expect(messagesList.status).toEqual(ListOperationResultStatus.Success)
        if (messagesList.status !== ListOperationResultStatus.Success) {
          assert.fail(`result status unexpectedly not Success`)
        }
        expect(messagesList.items).toHaveLength(2)
      })
      beforeEachComplete = true
    })

    afterAll(async () => {
      beforeEachComplete = false

      await teardown(
        { emailAddresses: [senderAddress, receiverAddress], sudos: [sudo] },
        { emailClient: instanceUnderTest, profilesClient, userClient },
      )
    })
    it('lists expected email messages', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          const inbound = messages.items.filter(
            (message) => message.direction === Direction.Inbound,
          )
          const outbound = messages.items.filter(
            (message) => message.direction === Direction.Outbound,
          )
          expect(outbound).toHaveLength(totalMessagesSent)
          expect(outbound[0].from).toEqual(messageDetails.from)
          expect(outbound[0].to).toEqual(messageDetails.to)
          expect(outbound[0].hasAttachments).toEqual(false)
          expect(outbound[0].size).toBeGreaterThan(0)

          expect(inbound).toHaveLength(0)
        },
        10000,
        1000,
      )

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: receiverAddress.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          const inbound = messages.items.filter(
            (message) => message.direction === Direction.Inbound,
          )
          const outbound = messages.items.filter(
            (message) => message.direction === Direction.Outbound,
          )
          expect(outbound).toHaveLength(0)

          expect(inbound).toHaveLength(totalMessagesSent)
          expect(inbound[0].from).toEqual(messageDetails.from)
          expect(inbound[0].to).toEqual(messageDetails.to)
          expect(inbound[0].hasAttachments).toEqual(false)
          expect(inbound[0].size).toBeGreaterThan(0)
        },
        10000,
        1000,
      )
    })

    it('lists expected email messages respecting limit', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              limit: 1,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeTruthy()
          expect(messages.items).toHaveLength(1)
        },
        10000,
        1000,
      )
    })

    it('should return unsubscribe headers when available', async () => {
      expectSetupComplete()

      await waitForExpect(async () => {
        const listResult =
          await instanceUnderTest.listEmailMessagesForEmailAddressId({
            emailAddressId: senderAddress.id,
          })
        if (listResult.status !== ListOperationResultStatus.Success) {
          expect.fail(`Unexpected non-success result ${listResult.status}`)
        }
        const messages = listResult.items
        for (const message of messages) {
          if (message.subject?.includes('Unsubscribable')) {
            expect(message.unsubscribe?.mailto).toContain(mailtoUnsub)
            expect(message.unsubscribe?.oneClickUrl).toContain(oneClickUrlUnsub)
          } else {
            expect(message.unsubscribe).toBeFalsy()
          }
        }
      })
    })

    it('lists expected email messages respecting sortDate date range', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: senderAddress.createdAt,
          endDate: new Date(senderAddress.createdAt.getTime() + 100000),
        },
      }
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              dateRange,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        20000,
        1000,
      )
    })

    it('lists expected email messages respecting updatedAt date range', async () => {
      expectSetupComplete()

      // List all inbound messages
      let inboundMessageIds: string[] = []
      await waitForExpect(
        async () => {
          const allMessages = await instanceUnderTest.listEmailMessages({})
          if (allMessages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${allMessages}`)
          }
          expect(allMessages.items).toHaveLength(totalMessagesSent * 2)

          inboundMessageIds = allMessages.items
            .filter((m) => m.direction == Direction.Inbound)
            .map((m) => m.id)
        },
        20000,
        1000,
      )

      // Update each inbound message's seen flag subsequently updating the modified date
      const timestamp = new Date()
      await waitForExpect(async () => {
        await expect(
          instanceUnderTest.updateEmailMessages({
            ids: inboundMessageIds,
            values: { seen: true },
          }),
        ).resolves.toMatchObject({ status: BatchOperationResultStatus.Success })
      })

      // List the newly updated email messages
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: receiverAddress.id,
              dateRange: {
                updatedAt: {
                  startDate: timestamp,
                  endDate: new Date(timestamp.getTime() + 100000),
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        20000,
        1000,
      )
    })

    it('returns empty list for out of range sort date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              dateRange: {
                sortDate: {
                  startDate: sudo.createdAt,
                  endDate: senderAddress.createdAt,
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('returns empty list for out of range updatedAt date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              dateRange: {
                updatedAt: {
                  startDate: sudo.createdAt,
                  endDate: senderAddress.createdAt,
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('should throw for multiple date ranges specified', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailAddressId({
          emailAddressId: senderAddress.id,
          dateRange: {
            sortDate: {
              startDate: senderAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
            updatedAt: {
              startDate: senderAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for sort date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailAddressId({
          emailAddressId: senderAddress.id,
          dateRange: {
            sortDate: {
              startDate: new Date(senderAddress.createdAt.getTime() + 100000),
              endDate: senderAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for updatedAt date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailAddressId({
          emailAddressId: senderAddress.id,
          dateRange: {
            updatedAt: {
              startDate: new Date(senderAddress.createdAt.getTime() + 100000),
              endDate: senderAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('lists expected email messages in ascending order', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: senderAddress.createdAt,
          endDate: new Date(senderAddress.createdAt.getTime() + 100000),
        },
      }
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              dateRange,
              sortOrder: SortOrder.Asc,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeLessThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        30000,
        1000,
      )
    })

    it('lists expected email messages in descending order', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              sortOrder: SortOrder.Desc,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        30000,
        1000,
      )
    })

    it('returns empty list for no criteria matches', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailAddressId({
          emailAddressId: v4(),
        }),
      ).resolves.toEqual({
        status: 'Success',
        items: [],
      })
    })

    it('should return partial result', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const keyArchive = await instanceUnderTest.exportKeys()
          await instanceUnderTest.reset()
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
            })

          expect(messages).not.toBeNull()
          expect(messages.status).toStrictEqual(
            ListOperationResultStatus.Partial,
          )
          if (messages.status !== ListOperationResultStatus.Partial) {
            assert.fail(`Expect result not returned: ${messages}`)
          }

          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(0)
          expect(messages.failed).toHaveLength(totalMessagesSent)
          const inbound = messages.failed.filter(
            (message) => message.item.direction === Direction.Inbound,
          )
          const outbound = messages.failed.filter(
            (message) => message.item.direction === Direction.Outbound,
          )
          expect(outbound).toHaveLength(totalMessagesSent)
          expect(inbound).toHaveLength(0)

          expect(outbound[0].cause).toBeInstanceOf(KeyNotFoundError)
          expect(outbound[1].cause).toBeInstanceOf(KeyNotFoundError)
          await instanceUnderTest.importKeys(keyArchive)
        },
        20000,
        1000,
      )
    })

    it('should respect includeDeletedMessages flag', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        40000,
        1000,
      )
      await expect(
        instanceUnderTest.deleteEmailMessage(sendResult!.id),
      ).resolves.toEqual({ id: sendResult!.id })
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent - 1)
        },
        40000,
        1000,
      )
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailAddressId({
              emailAddressId: senderAddress.id,
              includeDeletedMessages: true,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        40000,
        1000,
      )
    })
  })

  describe('listEmailMessagesForEmailFolderId', () => {
    beforeAll(async () => {
      const result = await setupEmailClient(log)
      instanceUnderTest = result.emailClient
      profilesClient = result.profilesClient
      userClient = result.userClient
      sudo = result.sudo
      sudoOwnershipProofToken = result.ownershipProofToken
      const emailServiceConfig = getEmailServiceConfig()
      senderAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-sender') },
      )
      receiverAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('list-test-receiver') },
      )
      for (let i = 0; i < totalMessagesSent; i++) {
        const subjectRandomizer = v4()
        const bodyRandomizer = v4()

        messageDetails = {
          from: [{ emailAddress: senderAddress.emailAddress }],
          to: [{ emailAddress: receiverAddress.emailAddress }],
          cc: [],
          bcc: [],
          replyTo: [{ emailAddress: senderAddress.emailAddress }],
          subject: 'Important Subject ' + subjectRandomizer,
          body: 'Hello, World ' + bodyRandomizer,
          attachments: [],
          encryptionStatus: EncryptionStatus.ENCRYPTED,
        }

        if (i % 2 === 0) {
          sendResult = await instanceUnderTest.sendEmailMessage({
            senderEmailAddressId: senderAddress.id,
            emailMessageHeader: {
              from: messageDetails.from[0],
              to: messageDetails.to ?? [],
              cc: messageDetails.cc ?? [],
              bcc: messageDetails.bcc ?? [],
              replyTo: messageDetails.replyTo ?? [],
              subject: messageDetails.subject ?? '',
            },
            body: messageDetails.body ?? 'Hello, World',
            attachments: messageDetails.attachments ?? [],
            inlineAttachments: messageDetails.inlineAttachments ?? [],
          })
        } else {
          messageDetails.subject = `Unsubscribable ${subjectRandomizer}`
          const rfc822 = [
            `From: ${messageDetails.from[0].emailAddress}`,
            `To: ${messageDetails.to![0].emailAddress}`,
            `Subject: ${messageDetails.subject}`,
            `Date: ${new Date().toUTCString()}`,
            `List-Unsubscribe: <${mailtoUnsub}>, <${oneClickUrlUnsub}>`,
            'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            '',
            messageDetails.body,
          ].join('\r\n')
          await sendRawEmailMessage(
            senderAddress.id,
            rfc822,
            senderAddress.identityId,
            emailServiceConfig.transientBucket,
            emailServiceConfig.region,
            result.s3Client,
            result.apiClient,
          )
        }
      }

      const folder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: receiverAddress.id,
        folderName: 'INBOX',
      })
      expect(folder).toBeDefined()
      if (!folder) {
        assert.fail('Unable to get INBOX folder in setup')
      }

      inboxFolder = folder

      await waitForExpect(async () => {
        const messagesList =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder.id,
          })

        expect(messagesList.status).toEqual(ListOperationResultStatus.Success)
        if (messagesList.status !== ListOperationResultStatus.Success) {
          assert.fail(`result status unexpectedly not Success`)
        }
        expect(messagesList.items).toHaveLength(2)
      })
      beforeEachComplete = true
    })

    it('lists expected email messages', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          expect(messages.items[0].folderId).toEqual(
            expect.stringContaining('INBOX'),
          )
          expect(messages.items[0].from).toEqual(messageDetails.from)
          expect(messages.items[0].to).toEqual(messageDetails.to)
          expect(messages.items[0].encryptionStatus).toEqual(
            messages.items[0].subject?.includes('Unsubscribable')
              ? EncryptionStatus.UNENCRYPTED
              : EncryptionStatus.ENCRYPTED,
          )
        },
        10000,
        1000,
      )
    })

    it('should return unsubscribe headers when available', async () => {
      expectSetupComplete()

      await waitForExpect(async () => {
        const listResult =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder?.id ?? '',
          })
        if (listResult.status !== ListOperationResultStatus.Success) {
          expect.fail(`Unexpected non-success result ${listResult.status}`)
        }
        const messages = listResult.items
        for (const message of messages) {
          if (message.subject?.includes('Unsubscribable')) {
            expect(message.unsubscribe?.mailto).toContain(mailtoUnsub)
            expect(message.unsubscribe?.oneClickUrl).toContain(oneClickUrlUnsub)
          } else {
            expect(message.unsubscribe).toBeFalsy()
          }
        }
      })
    })

    it('returns empty list for no criteria matches', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailFolderId({
          folderId: v4(),
        }),
      ).resolves.toEqual({
        status: 'Success',
        items: [],
      })
    })

    it('returns empty list when folder contains no messages', async () => {
      expectSetupComplete()

      const trashFolder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: senderAddress.id,
        folderName: 'TRASH',
      })
      await expect(
        instanceUnderTest.listEmailMessagesForEmailFolderId({
          folderId: trashFolder?.id ?? '',
        }),
      ).resolves.toEqual({
        status: 'Success',
        items: [],
      })
    })

    it('lists expected email messages respecting sortDate date range', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: receiverAddress.createdAt,
          endDate: new Date(receiverAddress.createdAt.getTime() + 100000),
        },
      }

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
              dateRange,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        20000,
        1000,
      )
    })

    it('lists expected email messages respecting updatedAt date range', async () => {
      expectSetupComplete()

      // List all inbound messages
      let inboundMessageIds: string[] = []
      await waitForExpect(
        async () => {
          const allMessages = await instanceUnderTest.listEmailMessages({})
          if (allMessages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${allMessages}`)
          }
          expect(allMessages.items).toHaveLength(totalMessagesSent * 2)

          inboundMessageIds = allMessages.items
            .filter((m) => m.direction == Direction.Inbound)
            .map((m) => m.id)
        },
        20000,
        1000,
      )

      // Update each inbound message's seen flag subsequently updating the modified date
      const timestamp = new Date()
      await waitForExpect(async () => {
        await expect(
          instanceUnderTest.updateEmailMessages({
            ids: inboundMessageIds,
            values: { seen: true },
          }),
        ).resolves.toMatchObject({ status: BatchOperationResultStatus.Success })
      })

      // List the newly updated email messages
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
              dateRange: {
                updatedAt: {
                  startDate: timestamp,
                  endDate: new Date(timestamp.getTime() + 100000),
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        20000,
        1000,
      )
    })

    it('returns empty list for out of range sort date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
              dateRange: {
                sortDate: {
                  startDate: sudo.createdAt,
                  endDate: receiverAddress.createdAt,
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('returns empty list for out of range updatedAt date', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
              dateRange: {
                updatedAt: {
                  startDate: sudo.createdAt,
                  endDate: receiverAddress.createdAt,
                },
              },
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('should throw for multiple date ranges specified', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailFolderId({
          folderId: inboxFolder?.id ?? '',
          dateRange: {
            sortDate: {
              startDate: receiverAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
            updatedAt: {
              startDate: receiverAddress.createdAt,
              endDate: new Date(senderAddress.createdAt.getTime() + 100000),
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for sort date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailFolderId({
          folderId: inboxFolder?.id ?? '',
          dateRange: {
            sortDate: {
              startDate: new Date(receiverAddress.createdAt.getTime() + 100000),
              endDate: receiverAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('should throw when input start date greater than end date for updatedAt date range', async () => {
      expectSetupComplete()

      await expect(
        instanceUnderTest.listEmailMessagesForEmailFolderId({
          folderId: inboxFolder?.id ?? '',
          dateRange: {
            updatedAt: {
              startDate: new Date(receiverAddress.createdAt.getTime() + 100000),
              endDate: receiverAddress.createdAt,
            },
          },
        }),
      ).rejects.toThrow(InvalidArgumentError)
    })

    it('lists expected email messages in ascending order', async () => {
      expectSetupComplete()

      const dateRange: EmailMessageDateRange = {
        sortDate: {
          startDate: receiverAddress.createdAt,
          endDate: new Date(receiverAddress.createdAt.getTime() + 100000),
        },
      }

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder?.id ?? '',
              dateRange,
              sortOrder: SortOrder.Asc,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeLessThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        35000,
        1000,
      )
    })

    it('lists expected email messages in descending order', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              sortOrder: SortOrder.Desc,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
          messages.items.forEach((item, index) => {
            if (index < messages.items.length - 1) {
              expect(item.sortDate.getTime()).toBeGreaterThan(
                messages.items[index + 1].sortDate.getTime(),
              )
            }
          })
        },
        30000,
        1000,
      )
    })

    it('should respect includeDeletedMessages flag', async () => {
      expectSetupComplete()

      const sentFolder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: senderAddress.id,
        folderName: 'SENT',
      })
      if (!sentFolder) {
        assert.fail('Could not find sent folder')
      }
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: sentFolder.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        30000,
        1000,
      )
      await expect(
        instanceUnderTest.deleteEmailMessage(sendResult!.id),
      ).resolves.toEqual({ id: sendResult!.id })
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: sentFolder.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent - 1)
        },
        30000,
        1000,
      )
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: sentFolder.id,
              includeDeletedMessages: true,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Expect result not returned: ${messages}`)
          }
          expect(messages.nextToken).toBeFalsy()
          expect(messages.items).toHaveLength(totalMessagesSent)
        },
        30000,
        1000,
      )
    })

    it('executes sign-in callback when ensureSignedIn is triggered', async () => {
      expectSetupComplete()

      // Set up callback to track when it gets executed
      let callbackExecuted = false
      let callbackError: Error | undefined
      instanceUnderTest.setSignInCallback({
        signIn: async () => {
          callbackExecuted = true
          // Re-sign in the user since we signed them out for this test
          try {
            await userClient.signInWithKey()
          } catch (error) {
            callbackError = error as Error
            throw error
          }
        },
      })

      // Sign out the user to trigger the callback
      await userClient.globalSignOut()

      try {
        // This should trigger the ensureSignedIn callback
        const messages = await instanceUnderTest.listEmailMessages({
          limit: 1,
        })

        // Verify the callback was executed and successful
        expect(callbackExecuted).toBe(true)
        expect(callbackError).toBeUndefined()
        expect(messages.status).toBe(ListOperationResultStatus.Success)
      } catch (error) {
        // If test fails, make sure we're signed back in for cleanup
        if (!callbackExecuted) {
          await userClient.signInWithKey()
        }
        throw error
      }
    })
  })

  describe('listEmailMessagesForEmailFolderId with filter', () => {
    let config: ConfigurationData
    let emailAlias: EmailAlias | undefined
    let aliasMessageSent = false

    beforeAll(async () => {
      const result = await setupEmailClient(log)
      instanceUnderTest = result.emailClient
      profilesClient = result.profilesClient
      userClient = result.userClient
      sudo = result.sudo
      sudoOwnershipProofToken = result.ownershipProofToken
      config = await instanceUnderTest.getConfigurationData()

      senderAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('filter-test-sender') },
      )
      receiverAddress = await provisionEmailAddress(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { localPart: generateSafeLocalPart('filter-test-receiver') },
      )

      // Provision a alias if aliases are enabled so we can exercise the mailboxIds ALIAS filter
      if (config.emailAliasesEnabled) {
        emailAlias = await provisionEmailAlias(
          sudoOwnershipProofToken,
          instanceUnderTest,
          { realAddress: receiverAddress.emailAddress },
        )
      }

      messageDetails = {
        from: [{ emailAddress: senderAddress.emailAddress }],
        to: [{ emailAddress: receiverAddress.emailAddress }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: 'Filter Test Subject',
        body: 'Filter Test Body',
        attachments: [],
        encryptionStatus: EncryptionStatus.ENCRYPTED,
      }

      for (let i = 0; i < totalMessagesSent; i++) {
        sendResult = await instanceUnderTest.sendEmailMessage({
          senderEmailAddressId: senderAddress.id,
          emailMessageHeader: {
            from: messageDetails.from[0],
            to: messageDetails.to ?? [],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: messageDetails.subject ?? '',
          },
          body: messageDetails.body ?? '',
          attachments: [],
          inlineAttachments: [],
        })
      }

      // If aliases are enabled, send a message from senderAddress TO the alias address.
      // The alias's realAddress is receiverAddress, so the message will be delivered
      // to receiverAddress's inbox with emailAliasId set — this is the message we use
      // to exercise the Alias mailboxIds filter.
      if (config.emailAliasesEnabled && emailAlias) {
        await instanceUnderTest.sendEmailMessage({
          senderEmailAddressId: senderAddress.id,
          emailMessageHeader: {
            from: { emailAddress: senderAddress.emailAddress },
            to: [{ emailAddress: emailAlias.aliasAddress }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: 'Aliased Filter Test',
          },
          body: 'Sent to alias address',
          attachments: [],
          inlineAttachments: [],
        })
        aliasMessageSent = true
      }

      const folder = await getFolderByName({
        emailClient: instanceUnderTest,
        emailAddressId: receiverAddress.id,
        folderName: 'INBOX',
      })
      if (!folder) {
        assert.fail('Unable to get INBOX folder in setup')
      }
      inboxFolder = folder

      const expectedCount = totalMessagesSent + (aliasMessageSent ? 1 : 0)
      await waitForExpect(async () => {
        const messagesList =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder.id,
          })
        expect(messagesList.status).toEqual(ListOperationResultStatus.Success)
        if (messagesList.status !== ListOperationResultStatus.Success) {
          assert.fail('result status unexpectedly not Success')
        }
        expect(messagesList.items).toHaveLength(expectedCount)
      })
      beforeEachComplete = true
    })

    afterAll(async () => {
      beforeEachComplete = false
      await teardown(
        { emailAddresses: [senderAddress, receiverAddress], sudos: [sudo] },
        { emailClient: instanceUnderTest, profilesClient, userClient },
      )
    })

    it('filters by direction Inbound', async () => {
      expectSetupComplete()

      const expectedCount = totalMessagesSent + (aliasMessageSent ? 1 : 0)

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            direction: { equal: Direction.Inbound },
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items).toHaveLength(expectedCount)
          expect(
            messages.items.every((m) => m.direction === Direction.Inbound),
          ).toBe(true)
        },
        10000,
        1000,
      )
    })

    it('filters by direction Outbound returns empty for inbox folder', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            direction: { equal: Direction.Outbound },
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items).toHaveLength(0)
        },
        10000,
        1000,
      )
    })

    it('filters by seen:false returns all unseen messages', async () => {
      expectSetupComplete()

      const expectedCount = totalMessagesSent + (aliasMessageSent ? 1 : 0)

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            seen: { equal: false },
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items.length).toBeGreaterThanOrEqual(expectedCount)
          expect(messages.items.every((m) => m.seen === false)).toBe(true)
        },
        10000,
        1000,
      )
    })

    it('filters by seen:true returns only seen messages after update', async () => {
      expectSetupComplete()

      // Get all messages in folder and mark one as seen
      let messageId: string
      await waitForExpect(
        async () => {
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items.length).toBeGreaterThan(0)
          messageId = messages.items[0].id
        },
        10000,
        1000,
      )

      await instanceUnderTest.updateEmailMessages({
        ids: [messageId!],
        values: { seen: true },
      })

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            seen: { equal: true },
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items.length).toBeGreaterThanOrEqual(1)
          expect(messages.items.every((m) => m.seen === true)).toBe(true)
        },
        10000,
        1000,
      )
    })

    it('filters by compound and filter (direction + seen)', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            and: [
              { direction: { equal: Direction.Inbound } },
              { seen: { equal: false } },
            ],
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          expect(messages.items.length).toBeGreaterThanOrEqual(1)
          expect(
            messages.items.every(
              (m) => m.direction === Direction.Inbound && m.seen === false,
            ),
          ).toBe(true)
        },
        10000,
        1000,
      )
    })

    it('filters by mailboxIds with Address type excludes aliased messages', async () => {
      expectSetupComplete()

      await waitForExpect(
        async () => {
          const filter: ListEmailMessagesFilter = {
            mailboxIds: [
              {
                type: MailboxType.Address,
                id: { equal: receiverAddress.id },
              },
            ],
          }
          const messages =
            await instanceUnderTest.listEmailMessagesForEmailFolderId({
              folderId: inboxFolder.id,
              filter,
            })
          if (messages.status !== ListOperationResultStatus.Success) {
            assert.fail(`Unexpected status: ${messages.status}`)
          }
          // Only direct (non-aliased) messages should be returned. When aliases are
          // enabled the inbox contains totalMessagesSent + 1 items, so this also
          // verifies that the aliased message is actively excluded by the filter.
          expect(messages.items).toHaveLength(totalMessagesSent)
          expect(
            messages.items.every((m) => m.emailAliasId === undefined),
          ).toBe(true)
        },
        10000,
        1000,
      )
    })

    it('filters by mailboxIds with Alias type', async () => {
      expectSetupComplete()

      if (config.emailAliasesEnabled && emailAlias) {
        // A message was sent TO the alias address in beforeAll; it should be delivered
        // to receiverAddress's inbox with emailAliasId set. Verify the filter returns only it.
        await waitForExpect(
          async () => {
            const filter: ListEmailMessagesFilter = {
              mailboxIds: [
                { type: MailboxType.Alias, id: { equal: emailAlias!.id } },
              ],
            }
            const messages =
              await instanceUnderTest.listEmailMessagesForEmailFolderId({
                folderId: inboxFolder.id,
                filter,
              })
            if (messages.status !== ListOperationResultStatus.Success) {
              assert.fail(`Unexpected status: ${messages.status}`)
            }
            expect(messages.items).toHaveLength(1)
            expect(messages.items[0].emailAliasId).toEqual(emailAlias!.id)
          },
          15000,
          1000,
        )
      } else {
        // Aliases not enabled — filter with a random alias id should return empty
        const filter: ListEmailMessagesFilter = {
          mailboxIds: [{ type: MailboxType.Alias, id: { equal: v4() } }],
        }
        const messages =
          await instanceUnderTest.listEmailMessagesForEmailFolderId({
            folderId: inboxFolder.id,
            filter,
          })
        if (messages.status !== ListOperationResultStatus.Success) {
          assert.fail(`Unexpected status: ${messages.status}`)
        }
        expect(messages.items).toHaveLength(0)
      }
    })
  })
})
