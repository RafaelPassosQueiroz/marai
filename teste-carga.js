import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
    thresholds: {
        http_req_failed: [
            { threshold: 'rate<0.01', abortOnFail: true }
        ],
        http_req_duration: ['p(95)<2000'],
    },
};

export default function () {
    const response = http.get(
        'https://marai-api.rafael-queiroz.workers.dev/api/config'
    );

    check(response, {
        'Status 200': (r) => r.status === 200,
    });

    sleep(3);
}
