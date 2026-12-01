// Заказы: расчёт корзины, создание, статус, отмена; столы и вызов со стола для своего QR-меню.

import { z } from 'zod'
import { getTool, postReadTool, writeTool, pointIdRequired, newExternalId } from './define.js'

const g = 'orders'
const fmt = (value) => new Intl.NumberFormat('ru-RU').format(value)

const modifier = z.object({
	product_id: z.number().int().positive().describe('Компонент из modifier_groups блюда'),
	quantity: z.number().positive().optional().describe('Штук на всю позицию; без price цену, бесплатный лимит группы и «входит в цену» считает сервер'),
	price: z.number().min(0).optional().describe('Цена партнёра за штуку, окончательная. Только если партнёр продаёт по своим ценам; иначе не передавайте'),
})

const item = z.object({
	product_id: z.number().int().positive().describe('Товар из меню; у товара с размерами — product_id размера из его sizes, товар целиком сервер отклонит'),
	quantity: z.number().positive().describe('Количество, дробное допустимо'),
	comment: z.string().max(255).optional().describe('Пожелание по позиции, уйдёт на кухню'),
	price: z.number().min(0).optional().describe('Цена партнёра за единицу блюда без модификаторов. Только для агрегатора со своими ценами; не передавайте — возьмётся цена меню'),
	modifiers: z.array(modifier).optional(),
})

// Цены, доставка и скидка агрегатора — общие для расчёта и создания
const partnerPricing = {
	delivery_price: z.number().min(0).optional().describe('Цена доставки партнёра; зоны заведения тогда не проверяются. Не передавайте — посчитается по зонам'),
	discount: z.number().min(0).optional().describe('Скидка партнёра на заказ суммой, не больше суммы позиций'),
}

const address = z.object({
	street: z.string().optional().describe('Улица и дом'),
	apartment: z.string().optional(),
	floor: z.string().optional(),
	entrance: z.string().optional(),
	intercom: z.string().optional(),
	latitude: z.number().optional(),
	longitude: z.number().optional(),
})

export const orderTools = [
	postReadTool({
		name: 'mison_order_calculate',
		group: g,
		title: 'Рассчитать корзину',
		description:
			'Считает итог заказа БЕЗ создания: цены, модификаторы, стоимость доставки (для order_type_id=3 нужны координаты адреса), недоступные позиции из стоп-листа. Вызывайте перед созданием заказа и показывайте сумму человеку.',
		path: '/orders/calculate',
		input: {
			point_id: pointIdRequired,
			order_type_id: z.number().int().optional().describe('1 зал, 2 с собой, 3 доставка'),
			address: address.optional().describe('Для доставки — хотя бы координаты'),
			items: z.array(item).min(1),
			...partnerPricing,
		},
	}),
	writeTool({
		name: 'mison_order_create',
		group: g,
		title: 'Создать заказ',
		description:
			'Создаёт заказ на точке (зал, с собой, доставка) — он попадёт на кассу и на кухню. Цены считает сервер по ценам заведения; ' +
			'агрегатор со своими ценами передаёт items[].price, delivery_price, discount и courier — они берутся как есть, без сверки с меню. ' +
			'Сначала mison_order_calculate, покажите человеку состав и сумму, дождитесь «да». Тип оплаты — из mison_reference (payment_types). Для доставки обязателен адрес. ' +
			'Отменить можно только пока заказ не принят кассой.',
		idempotent: true,
		input: {
			point_id: pointIdRequired,
			order_type_id: z.number().int().describe('1 зал, 2 с собой, 3 доставка'),
			payment_type_id: z.number().int().describe('Тип оплаты точки из mison_reference'),
			client: z.object({ phone: z.string().describe('Телефон гостя'), name: z.string().optional() }),
			items: z.array(item).min(1),
			address: address.optional().describe('Обязателен для доставки'),
			comment: z.string().max(500).optional(),
			persons: z.number().int().positive().optional(),
			table_id: z.number().int().optional().describe('Стол, для заказа в зале'),
			scheduled_at: z.string().optional().describe('Предзаказ, ISO-8601 с часовым поясом'),
			external_id: z.string().max(100).optional().describe('Не передавайте — вернёте тот, что дал первый вызов'),
			...partnerPricing,
			courier: z.object({ name: z.string().max(255).optional(), phone: z.string().max(50).optional() }).optional().describe('Курьер партнёра — кассир увидит его в карточке заказа'),
			external_number: z.string().max(64).optional().describe('Номер заказа у партнёра, который видит гость'),
			source: z.string().max(64).optional().describe('Название сервиса партнёра'),
		},
		summary: (args) => {
			args.external_id = args.external_id || newExternalId()
			const lines = args.items.map((line) => `  • товар ${line.product_id} × ${fmt(line.quantity)}${line.price !== undefined ? ` по ${fmt(line.price)} (цена партнёра)` : ''}${line.comment ? ` (${line.comment})` : ''}`)
			return [
				`Точка ${args.point_id}, тип заказа ${args.order_type_id}, оплата ${args.payment_type_id}.`,
				`Гость: ${args.client.name || ''} ${args.client.phone}.`,
				args.address?.street ? `Адрес: ${args.address.street}.` : null,
				...lines,
				args.delivery_price !== undefined ? `Доставка партнёра: ${fmt(args.delivery_price)}.` : null,
				args.discount ? `Скидка партнёра: ${fmt(args.discount)}.` : null,
				args.courier?.name || args.courier?.phone ? `Курьер: ${args.courier.name || ''} ${args.courier.phone || ''}.` : null,
				args.comment ? `Комментарий: ${args.comment}` : null,
				'Заказ уйдёт на кассу и на кухню.',
				`При повторном вызове передайте external_id=${args.external_id}.`,
			]
				.filter(Boolean)
				.join('\n')
		},
		run: (args, client) => client.request('POST', '/orders', { body: { ...args, external_id: args.external_id || newExternalId() }, idempotent: true }),
	}),
	getTool({
		name: 'mison_order_status',
		group: g,
		title: 'Статус заказа',
		description: 'Заказ по его order_id: статус, состав, сумма, доставка.',
		path: '/orders/{order_id}',
		pathParams: ['order_id'],
		input: { order_id: z.number().int().positive() },
	}),
	writeTool({
		name: 'mison_order_cancel',
		group: g,
		title: 'Отменить заказ',
		description:
			'Отменяет заказ, пока касса его не приняла (после этого — только на кассе, придёт 409). Причину берите из mison_reference (cancel_causes), без неё отмена не попадёт в отчёт по причинам. Спросите человека, прежде чем отменять.',
		destructive: true,
		idempotent: true,
		input: {
			order_id: z.number().int().positive(),
			cancel_cause_id: z.number().int().optional().describe('Причина из cancel_causes'),
			comment: z.string().max(255).optional(),
		},
		summary: (args) => `Отмена заказа ${args.order_id}${args.comment ? `, комментарий: ${args.comment}` : ''}. Если касса уже приняла заказ, отмена не пройдёт.`,
		run: (args, client) => {
			const { order_id, ...body } = args
			return client.request('POST', `/orders/${order_id}/cancel`, { body, idempotent: true })
		},
	}),
	getTool({
		name: 'mison_tables',
		group: g,
		title: 'Столы точки',
		description:
			'Залы и столы точки: id стола (тот же table_id, что в заказе в зал и в брони), uuid из QR-кода стола Mison, название, вместимость. ' +
			'Нужен, чтобы сопоставить свои QR-коды со столами и отправить вызов со стола (mison_table_call).',
		path: '/tables',
		input: { point_id: pointIdRequired },
	}),
	writeTool({
		name: 'mison_table_call',
		group: g,
		title: 'Вызов со стола',
		description:
			'Зовёт официанта (call_waiter) или просит счёт (request_bill) со стола — как кнопка в QR-меню: касса объявит стол голосом, ' +
			'вызов появится на ТВ-экране зала, уведомление получит официант открытого счёта на столе (нет счёта — все официанты точки). ' +
			'table_id берите из mison_tables, не придумывайте. Один и тот же вызов со стола принимается раз в cooldown_seconds: ' +
			'ответ 429 значит, что официанта уже позвали, — не повторяйте. Спросите человека, прежде чем звать: в зале это сразу слышно.',
		input: {
			point_id: pointIdRequired,
			table_id: z.number().int().positive().describe('Стол из mison_tables'),
			action_code: z.enum(['call_waiter', 'request_bill']).describe('call_waiter — позвать официанта, request_bill — попросить счёт'),
			guest_id: z.string().max(100).optional().describe('Ваш идентификатор гостя, попадёт в журнал вызовов заведения'),
		},
		summary: (args) =>
			`${args.action_code === 'request_bill' ? 'Попросить счёт' : 'Позвать официанта'} к столу ${args.table_id} на точке ${args.point_id}. ` +
			'Касса объявит стол голосом, уведомление получит официант этого стола.',
		run: (args, client) => {
			const { table_id, ...body } = args
			return client.request('POST', `/tables/${table_id}/calls`, { body })
		},
	}),
]
