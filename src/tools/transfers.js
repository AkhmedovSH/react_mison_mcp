// Перемещения: между складами одной точки и на точку другого логина.

import { z } from 'zod'
import { getTool, writeTool, pointIdRequired, newExternalId } from './define.js'

const g = 'transfers'

const fmt = (value) => new Intl.NumberFormat('ru-RU').format(value)

const warehouse = (label) => z.number().int().positive().describe(label)

const lines = (withPrice) =>
	z
		.array(
			z.object({
				product_id: z.number().int().positive().describe('Товар из mison_transfer_stock'),
				quantity: z.number().positive().describe('Количество в единице товара'),
				...(withPrice
					? { sale_price: z.number().min(0).optional().describe('Цена для получателя за единицу; без неё — цена по наценке товара и markup_type, как в кабинете (transfer_price из mison_transfer_stock). От неё считается долг получателя') }
					: {}),
			}),
		)
		.min(1)
		.max(200)
		.describe('Что перемещаем; один товар — одна строка')

export const transferTools = [
	getTool({
		name: 'mison_transfer_recipients',
		group: g,
		title: 'Получатели внешних перемещений',
		description:
			'Точки других логинов, на которые эта точка может отправлять товар (получатель сам разрешил отгрузку), и их склады. recipient_id — это to_point_id для mison_transfer_external. Если список пуст — отправлять некому, договариваться нужно в кабинете. ' +
			'Условия пары: settlement_mode — none (без расчётов: своя компания, товар по себестоимости, долга нет), management (взаиморасчёт без НДС), sale (продажа: долг и НДС); price_policy — правило цены: cost, cost_markup, sale_price_markup считает сервер, свою sale_price можно задать только при manual.',
		path: '/transfers/recipients',
		input: { point_id: pointIdRequired },
	}),
	getTool({
		name: 'mison_transfer_stock',
		group: g,
		title: 'Что на складе для перемещения',
		description:
			'Остатки склада с типом товара (product_type_name: «Элемент» — сырьё, «Продукт», «Заготовка»), себестоимостью, ценой продажи, наценкой товара (markup_percent, markup_round) и transfer_price — ценой за единицу, которую поставит перемещение на другой логин, как в кабинете (зависит от markup_type: 0 — себестоимость + наценка, 1 — от цены продажи, 2 — себестоимость без наценки). Покажите человеку transfer_price, а не себестоимость. Список постраничный: is_truncated=true — берите следующую страницу с offset=next_offset. От этого собирают перемещение. can_transfer_external=false — товар списывается по техкарте, на другой логин через API его не отправить (только между своими складами или в кабинете). Ищите по части названия; only_with_balance=true — только то, что есть на складе.',
		path: '/transfers/stock',
		input: {
			point_id: pointIdRequired,
			warehouse_id: warehouse('Склад из mison_receipt_warehouses'),
			search: z.string().optional().describe('Часть названия'),
			only_with_balance: z.boolean().optional(),
			limit: z.number().int().positive().max(200).optional(),
			offset: z.number().int().min(0).optional().describe('Сколько товаров пропустить; следующая страница — next_offset из ответа'),
			markup_type: z.number().int().min(0).max(2).optional().describe('Тип наценки для transfer_price: 0 (по умолчанию) — себестоимость + наценка, 1 — от цены продажи, 2 — себестоимость'),
		},
	}),
	writeTool({
		name: 'mison_transfer_internal',
		group: g,
		title: 'Переместить между складами',
		description:
			'Перемещает товар между складами ОДНОЙ точки: ПРОВОДИТСЯ СРАЗУ — остаток уходит со склада-источника и приходит на склад-получатель. Деньги не двигаются. ' +
			'Себестоимость и остаток считает сервер; не хватает остатка — 409 и список нехваток, ничего не записывается. Отменить можно только удалением документа в кабинете. ' +
			'Склады берите из mison_receipt_warehouses, товары из mison_transfer_stock, не угадывайте. Покажите человеку, что и откуда куда, и дождитесь «да». Повтор с тем же external_id документ не дублирует.',
		idempotent: true,
		input: {
			point_id: pointIdRequired,
			from_warehouse_id: warehouse('Склад-источник'),
			to_warehouse_id: warehouse('Склад-получатель той же точки'),
			items: lines(false),
			note: z.string().max(500).optional(),
			external_id: z.string().max(100).optional().describe('Не передавайте — вернёте тот, что дал первый вызов'),
		},
		summary: (args) => {
			args.external_id = args.external_id || newExternalId()
			return [
				`Точка ${args.point_id}: со склада ${args.from_warehouse_id} на склад ${args.to_warehouse_id}.`,
				...args.items.map((item) => `  • товар ${item.product_id}: ${fmt(item.quantity)}`),
				'Перемещение будет ПРОВЕДЕНО СРАЗУ: остаток источника уменьшится, получателя — вырастет.',
				args.note ? `Примечание: ${args.note}` : null,
				`При повторном вызове передайте external_id=${args.external_id}.`,
			]
				.filter(Boolean)
				.join('\n')
		},
		run: (args, client) => client.request('POST', '/transfers/internal', { body: { ...args, external_id: args.external_id || newExternalId() }, idempotent: true }),
	}),
	writeTool({
		name: 'mison_transfer_external',
		group: g,
		title: 'Отправить товар на другой логин',
		description:
			'Отгрузка на точку ДРУГОГО логина (партнёру). ПО УМОЛЧАНИЮ — ЧЕРНОВИК: остаток и долг не двигаются, человек проверит и отправит в кабинете. ' +
			'Отправить сразу (is_draft=false) — только по явной просьбе и после того, как человек увидел получателя, состав и суммы: у вас спишется остаток, получателю поставится долг на сумму по ценам продажи (при settlement_mode=none — без долга) и уйдёт уведомление; он примет товар у себя в кабинете или откажется с причиной (status=rejected, товар вернётся). ' +
			'Цену строк считает сервер по price_policy пары из mison_transfer_recipients; sale_price и markup_type действуют только при price_policy=manual. ' +
			'Получателя и его склад берите из mison_transfer_recipients (только тот, кто разрешил отгрузку), товары — из mison_transfer_stock; товары по техкарте через API не уходят. ' +
			'Не хватает остатка при отправке — 409. Отменить отправленное можно только удалением в кабинете. Повтор с тем же external_id документ не дублирует.',
		destructive: true,
		idempotent: true,
		input: {
			point_id: pointIdRequired,
			from_warehouse_id: warehouse('Склад-источник'),
			to_point_id: z.string().describe('recipient_id из mison_transfer_recipients'),
			to_warehouse_id: warehouse('Склад получателя из mison_transfer_recipients; можно не указывать — выберет получатель').optional(),
			items: lines(true),
			is_draft: z.boolean().optional().describe('true (по умолчанию) — черновик; false — отправить сразу'),
			markup_type: z.number().int().min(0).max(2).optional().describe('Как считать цену строк без sale_price, как в кабинете: 0 (по умолчанию) — себестоимость + наценка товара, 1 — от цены продажи, 2 — себестоимость без наценки'),
			note: z.string().max(500).optional(),
			external_id: z.string().max(100).optional().describe('Не передавайте — вернёте тот, что дал первый вызов'),
		},
		summary: (args) => {
			args.external_id = args.external_id || newExternalId()
			const draft = args.is_draft !== false
			return [
				`Точка ${args.point_id}, склад ${args.from_warehouse_id} → получатель ${args.to_point_id}${args.to_warehouse_id ? `, его склад ${args.to_warehouse_id}` : ''}.`,
				...args.items.map((item) => `  • товар ${item.product_id}: ${fmt(item.quantity)}${item.sale_price !== undefined ? ` по ${fmt(item.sale_price)}` : ''}`),
				draft
					? 'Это ЧЕРНОВИК: остаток и долг не изменятся, человек отправит его в кабинете.'
					: 'Товар будет ОТПРАВЛЕН СРАЗУ: ваш остаток уменьшится, получателю поставится долг по ценам продажи, ему уйдёт уведомление.',
				args.note ? `Примечание: ${args.note}` : null,
				`При повторном вызове передайте external_id=${args.external_id}.`,
			]
				.filter(Boolean)
				.join('\n')
		},
		run: (args, client) => {
			const body = { ...args, is_draft: args.is_draft !== false, external_id: args.external_id || newExternalId() }
			return client.request('POST', '/transfers/external', { body, idempotent: true })
		},
	}),
	getTool({
		name: 'mison_get_transfer',
		group: g,
		title: 'Принятое перемещение',
		description:
			'Перемещение по external_id: internal — posted или deleted; external — draft (ждёт отправки в кабинете), sent (отправлено, получатель ещё не принял), accepted (принято), rejected (получатель отказался: товар вернулся, долга нет, причина в reject_reason), deleted. Со строками, суммами и settlement_mode. Если получатель принял меньше отправленного — accepted с актом расхождений: discrepancy {action: return — недостающее вернулось на склад отправителя, shortage — вернулось и списано недостачей; comment; amount}, у строк sent_quantity (отправлено), quantity — принятое.',
		path: '/transfers',
		input: { external_id: z.string().describe('Тот external_id, с которым создавали перемещение') },
	}),
]
