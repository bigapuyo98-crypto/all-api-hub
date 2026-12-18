import { Copy } from "lucide-react"
import { useTranslation } from "react-i18next"

import { CURRENCIES } from "~/constants/money"
import toast from "~/lib/notify"
import { ASSET_KINDS } from "~/services/amounts/financialConstants"
import type {
  AccountObservedMetric,
  AccountSyncedProfileSnapshot,
  CurrencyType,
} from "~/types"
import { formatBalanceAmount } from "~/utils/core/money"

import { FinancialObservationTime } from "../../FinancialObservationTime"

/** 部分同步失败时，每个沿用的值保留自己的观测时间。 */
function LastKnown({ reading }: { reading?: AccountObservedMetric<unknown> }) {
  const { t } = useTranslation("account")
  if (!reading?.lastKnown) return null
  return (
    <span className="flex flex-wrap items-center gap-1 text-muted-foreground">
      {t("financial.lastKnown")}{" "}
      <FinancialObservationTime observedAt={reading.observedAt} />
    </span>
  )
}

/** 累计数据独立于今日用量，空模型列表与未获取的列表分别展示。 */
export function AccountProfileDetails({
  profile,
  currency,
  exchangeRate,
}: {
  profile: AccountSyncedProfileSnapshot
  currency?: CurrencyType
  exchangeRate?: number
}) {
  const { t, i18n } = useTranslation("account")
  const {
    lifetimeUsedUsd: used,
    lifetimeRequestCount: requests,
    userGroup: group,
    availableModels: models,
  } = profile
  const unavailable = t("profile.unavailable")
  const amount = used
    ? formatBalanceAmount(
        {
          asset: { kind: ASSET_KINDS.Currency, code: CURRENCIES.USD },
          value: used.value,
        },
        i18n.language,
        currency,
        exchangeRate,
      )
    : unavailable
  /** 只复制模型标识，剪贴板拒绝时不展示浏览器错误原文。 */
  async function copyModel(model: string) {
    try {
      await navigator.clipboard.writeText(model)
      toast.success(t("messages.modelNameCopied", { model }))
    } catch {
      toast.error(t("common:feedback.copyFailed"))
    }
  }
  return (
    <section className="mt-3 min-w-0 space-y-3 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3>{t("profile.heading")}</h3>
        <FinancialObservationTime observedAt={profile.observedAt} />
      </div>
      <dl className="grid min-w-0 gap-2 tabular-nums @sm/account-row:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">
            {t("profile.lifetimeConsumption")}
          </dt>
          <dd className="font-medium break-all">
            {amount}
            <LastKnown reading={used} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {t("profile.lifetimeRequests")}
          </dt>
          <dd className="font-medium">
            {requests
              ? requests.value.toLocaleString(i18n.language)
              : unavailable}
            <LastKnown reading={requests} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("profile.userGroup")}</dt>
          <dd className="break-all">
            {group ? (
              <span className="rounded bg-muted px-1.5 font-medium">
                {group.value}
              </span>
            ) : (
              unavailable
            )}
            <LastKnown reading={group} />
          </dd>
        </div>
      </dl>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          {t("profile.availableModels")}{" "}
          {models && <span>{models.value.length}</span>}
          <LastKnown reading={models} />
        </div>
        {!models ? (
          <p>{t("profile.modelsUnavailable")}</p>
        ) : models.value.length === 0 ? (
          <p>{t("profile.noAvailableModels")}</p>
        ) : (
          <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto p-1">
            {models.value.map((model) => (
              <button
                type="button"
                key={model}
                title={model}
                aria-label={t("profile.copyModelName", { model })}
                onClick={() => void copyModel(model)}
                className="flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-border px-2 py-1 text-left break-all hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{model}</span>
                <Copy
                  aria-hidden
                  className="size-3 shrink-0 text-muted-foreground"
                />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
