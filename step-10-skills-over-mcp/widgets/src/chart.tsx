import { isSummary } from "./data";
import { mount } from "./host";
import { SalesChart } from "./SalesChart";

mount("sales-chart", isSummary, ({ data }) => <SalesChart data={data} />);
