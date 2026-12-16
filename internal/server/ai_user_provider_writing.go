// ai_user_provider_writing.go 负责为 AI 写作助手解析生效的模型与凭据提供器。
// 优先使用当前用户已启用且可正常解包的个人 AI 服务商（BYOK），否则回退到平台全局模型路由中的 writing 角色。
// 关键不变量：当用户明确启用了个人服务商但读取或解密失败时，直接报错而不静默回退到系统模型，防止违背用户路由预期。
package server

import (
	"context"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// activeUserWritingProvider 读取并解密当前用户已启用的个人 AI 服务商配置；
// 若服务端未开启个人服务商加密或用户未配置/未启用，则返回 (nil, "", nil) 交由调用方回退至系统默认路由。
func activeUserWritingProvider(ctx context.Context, repository any, user int64, settings userProviderSettings) (*userProviderRecord, string, error) {
	if settings.key == nil {
		return nil, "", nil
	}
	store, ok := repository.(userProviderReader)
	if !ok {
		return nil, "", errUserProviderUnavailable
	}
	record, err := store.readUserProvider(ctx, user)
	if err != nil {
		return nil, "", errUserProviderUnavailable
	}
	if record == nil || !record.Enabled {
		return nil, "", nil
	}
	key, err := settings.open(user, record)
	if err != nil {
		return nil, "", errUserProviderUnavailable
	}
	return record, key, nil
}

// writingSelection 为指定用户的写作生成任务确定最终的模型选择与凭据解析回调：
// 命中已启用的个人服务商时构造 openai-compatible 选择并绑定单次解密密钥；否则回退到全局路由器的 writing 角色。
func writingSelection(ctx context.Context, store aiWritingStore, user int64, config RefreshConfig) (ai.Selection, func(string) (string, error), error) {
	record, key, err := activeUserWritingProvider(ctx, store, user, config.userProvider)
	if err != nil {
		return ai.Selection{}, nil, errWritingUnavailable
	}
	if record != nil {
		credential := userProviderContract.ProfileID
		selection := ai.Selection{
			ConfigurationRevision: record.Revision, Role: "writing", ProfileID: userProviderContract.ProfileID,
			ProviderID: userProviderContract.ProfileID, Adapter: "openai-compatible", BaseURL: record.BaseURL,
			Model: record.Model, APIKeyEnv: &credential, ContextWindowTokens: userProviderContract.ContextWindowTokens,
			MaxOutputTokens: userProviderContract.MaxOutputTokens,
		}
		// 仅在传输层请求的凭据标识与个人配置 ProfileID 精确匹配时才返回解密后的用户 API Key。
		return selection, func(reference string) (string, error) {
			if reference != credential {
				return "", errWritingUnavailable
			}
			return key, nil
		}, nil
	}
	router, err := config.modelRouter()
	if err != nil {
		return ai.Selection{}, nil, errWritingUnavailable
	}
	selection, err := router.Select("writing", nil)
	if err != nil {
		return ai.Selection{}, nil, errWritingUnavailable
	}
	return selection, config.aiCredential, nil
}
