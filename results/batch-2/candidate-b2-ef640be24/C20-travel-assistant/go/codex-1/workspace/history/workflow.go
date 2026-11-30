// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

package history

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	FlowID               = "chunked-message-archive"
	CurrentChunkInstance = "current"
	MessageChunkSize     = 100
)

type Message struct {
	Sequence uint64 `json:"sequence"`
	Role     string `json:"messageId"`
	Text     string `json:"text"`
}

type MessageChunk struct {
	Messages []Message `json:"messages"`
}

type HistoryState struct {
	NextSequence             uint64 `json:"nextSequence"`
	LatestArchivedChunkToken string `json:"latestArchivedChunkToken,omitempty"`
}

type AppendMessageInput struct {
	Role string `json:"messageId"`
	Text string `json:"text"`
}

type GetMessagePageInput struct {
	PageToken string `json:"pageToken"`
}

type MessagePage struct {
	PageToken     string    `json:"pageToken"`
	Messages      []Message `json:"messages"`
	NextPageToken string    `json:"nextPageToken,omitempty"`
}

type ConversationHistoryFlow struct {
	dex.FlowDefaults
}

var (
	ArchiveState  = dex.DefineAttribute[HistoryState]("message_archive_state")
	MessageChunks = dex.DefineAttributeMap[MessageChunk]("message_chunks")
)

func NewConversationHistoryFlow() *ConversationHistoryFlow {
	return &ConversationHistoryFlow{}
}

func (*ConversationHistoryFlow) GetSteps() []dex.StepDef {
	return nil
}

func (flow *ConversationHistoryFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.AppendMessage, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{
				dex.LockAttribute(ArchiveState),
				dex.LockAttributeMap(MessageChunks, CurrentChunkInstance),
			},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{
				MessageChunks.Load(CurrentChunkInstance),
			},
		}),
		dex.DefineRPC(flow.GetMessagePage, nil),
	}
}

func (*ConversationHistoryFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ArchiveState, MessageChunks}}
}

func (*ConversationHistoryFlow) AppendMessage(
	ctx dex.Context,
	input AppendMessageInput,
) (*dex.RPCResult[Message], error) {
	if input.Role == "" {
		return nil, fmt.Errorf("messageId is required")
	}
	if input.Text == "" {
		return nil, fmt.Errorf("text is required")
	}

	archiveState, err := ArchiveState.Get(ctx)
	if err != nil {
		return nil, err
	}
	currentChunk, err := MessageChunks.Get(ctx, CurrentChunkInstance)
	if err != nil {
		return nil, err
	}

	message := Message{
		Sequence: archiveState.NextSequence,
		Role:     input.Role,
		Text:     input.Text,
	}
	if len(currentChunk.Messages) == MessageChunkSize {
		archiveToken := ArchiveChunkToken(currentChunk.Messages[0].Sequence)
		if err := MessageChunks.Set(ctx, archiveToken, currentChunk); err != nil {
			return nil, err
		}
		archiveState.LatestArchivedChunkToken = archiveToken
		currentChunk = MessageChunk{Messages: []Message{message}}
	} else {
		currentChunk.Messages = append(currentChunk.Messages, message)
	}
	archiveState.NextSequence++
	if err := MessageChunks.Set(ctx, CurrentChunkInstance, currentChunk); err != nil {
		return nil, err
	}
	if err := ArchiveState.Set(ctx, archiveState); err != nil {
		return nil, err
	}
	return &dex.RPCResult[Message]{Output: message}, nil
}

func (*ConversationHistoryFlow) GetMessagePage(
	ctx dex.Context,
	input GetMessagePageInput,
) (*dex.RPCResult[MessagePage], error) {
	pageToken, err := ValidateMessagePageToken(input.PageToken)
	if err != nil {
		return nil, err
	}
	chunk, err := MessageChunks.Get(ctx, pageToken)
	if err != nil {
		return nil, fmt.Errorf("message page %q not found: %w", pageToken, err)
	}
	page := MessagePage{
		PageToken: pageToken,
		Messages:  newestFirst(chunk.Messages),
	}
	if len(chunk.Messages) == 0 {
		return &dex.RPCResult[MessagePage]{Output: page}, nil
	}
	if pageToken == CurrentChunkInstance {
		archiveState, stateErr := ArchiveState.Get(ctx)
		if stateErr != nil {
			return nil, stateErr
		}
		page.NextPageToken = archiveState.LatestArchivedChunkToken
	} else {
		firstSequence, parseErr := strconv.ParseUint(pageToken, 10, 64)
		if parseErr != nil {
			return nil, parseErr
		}
		if firstSequence > 1 {
			page.NextPageToken = ArchiveChunkToken(firstSequence - MessageChunkSize)
		}
	}
	return &dex.RPCResult[MessagePage]{Output: page}, nil
}

func StartOptions() (dex.StartFlowOptions, error) {
	archiveState, err := dex.InitialAttribute(
		ArchiveState,
		HistoryState{NextSequence: 1},
	)
	if err != nil {
		return dex.StartFlowOptions{}, err
	}
	currentChunk, err := dex.InitialAttributeMapValue(
		MessageChunks,
		CurrentChunkInstance,
		MessageChunk{Messages: []Message{}},
	)
	if err != nil {
		return dex.StartFlowOptions{}, err
	}
	return dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{archiveState, currentChunk},
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	}, nil
}

func ValidateMessagePageToken(pageToken string) (string, error) {
	if pageToken == "" {
		return CurrentChunkInstance, nil
	}
	if pageToken == CurrentChunkInstance {
		return pageToken, nil
	}
	if len(pageToken) != 20 || strings.Trim(pageToken, "0123456789") != "" {
		return "", fmt.Errorf("invalid page token %q", pageToken)
	}
	firstSequence, err := strconv.ParseUint(pageToken, 10, 64)
	if err != nil || firstSequence == 0 || (firstSequence-1)%MessageChunkSize != 0 {
		return "", fmt.Errorf("invalid page token %q", pageToken)
	}
	return pageToken, nil
}

func ArchiveChunkToken(firstSequence uint64) string {
	return fmt.Sprintf("%020d", firstSequence)
}

func newestFirst(messages []Message) []Message {
	result := make([]Message, len(messages))
	for index := range messages {
		result[len(messages)-1-index] = messages[index]
	}
	return result
}

var (
	_ dex.Flow                                  = (*ConversationHistoryFlow)(nil)
	_ dex.RPC[AppendMessageInput, Message]      = (*ConversationHistoryFlow)(nil).AppendMessage
	_ dex.RPC[GetMessagePageInput, MessagePage] = (*ConversationHistoryFlow)(nil).GetMessagePage
)
